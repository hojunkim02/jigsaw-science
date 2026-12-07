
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

// ---------- 팀 실시간 연결 (여러분의 Netlify 함수가 중계) ----------
// 모든 학생은 서버에 자기 상태를 기록하고 짧은 간격으로 폴링한다.
// 방장(첫 입장자)이 방 상태를 모두에게 뿌린다. 별도의 설정·입장 코드는 필요 없다.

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
  { no: 5, title: "감상·제출", loc: "home", req: "감상 작성 후 학습지 제출" },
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

// ---------- P2P 직접 연결 (WebRTC) 시작 ----------
// 같은 방의 팀원과 브라우저끼리 직접 데이터 통로를 여는 계층. 연결되면 메시지가
// 즉시(0.1초 안쪽) 전달된다. 연결이 안 되면 서버 중계(롱폴링)만으로 계속 동작한다.
//
// 연결 규칙 (동시 입장 경합을 결정적으로 해결한다):
// - 방의 허브 역할을 할 "방장 피어" 아이디는 h-방아이디 하나뿐이다.
// - 모두가 처음에 방장 아이디를 선점해 본다. 따로 상의하지 않아도 PeerJS 서버가
//   딱 한 명에게만 아이디를 주고, 나머지는 "이미 사용 중" 오류를 받는다.
// - 아이디를 얻은 사람이 허브가 되고, 나머지는 자동으로 허브에 클라이언트로 접속한다.
// - 허브가 연결을 끊으면 남은 사람들이 다시 선점 경쟁을 해서 새 허브가 나온다.
function makeP2P(ctx) {
  var PeerCtor = ctx.Peer;
  var hostId = "h-" + ctx.roomId;
  var myId = ctx.myId;
  var onMsg = ctx.onMsg || function () {};
  var log = ctx.log || function () {};
  var onStatus = ctx.onStatus || function () {};
  var retryMs = typeof ctx.retryMs === "number" ? ctx.retryMs : 2500;
  var openTimeoutMs = typeof ctx.openTimeoutMs === "number" ? ctx.openTimeoutMs : 8000;

  var gen = 0;
  var stopped = false;
  var amHost = false;
  var hostPeer = null;
  var clientPeer = null;
  var clientConn = null;
  var hostConns = [];
  var retryTimer = null;
  var status = "off";

  function setStatus(s) { status = s; try { onStatus(s); } catch (e) {} }
  function destroyPeer(p) { if (!p) return; try { p.destroy(); } catch (e) {} }
  function destroyAll() {
    destroyPeer(hostPeer); hostPeer = null;
    destroyPeer(clientPeer); clientPeer = null;
    clientConn = null; hostConns = []; amHost = false;
  }
  function sendTo(connList, payload) {
    for (var i = 0; i < connList.length; i++) {
      try { if (connList[i] && connList[i].open) connList[i].send(payload); } catch (e) {}
    }
  }
  // 내가 방장(허브)일 때: 받은 메시지를 보낸 사람 빼고 다른 팀원에게도 전달한다
  function relayToOthers(fromConn, payload) {
    var others = [];
    for (var i = 0; i < hostConns.length; i++) {
      if (hostConns[i] !== fromConn && hostConns[i].open) others.push(hostConns[i]);
    }
    sendTo(others, payload);
  }
  function handleData(d, fromConn) {
    if (!d || !d.from || !d.body) return;
    try { onMsg(d.from, d.body); } catch (e) {}
    if (amHost) relayToOthers(fromConn, d);
  }
  function dropConn(conn) {
    var i = hostConns.indexOf(conn);
    if (i >= 0) hostConns.splice(i, 1);
    if (conn === clientConn) { clientConn = null; scheduleReconnect(); }
  }
  function wireConn(conn) {
    try { conn.on("data", function (d) { handleData(d, conn); }); } catch (e) {}
    try { conn.on("close", function () { dropConn(conn); }); } catch (e) {}
    try { conn.on("error", function () { dropConn(conn); }); } catch (e) {}
  }
  function scheduleReconnect() {
    if (stopped || retryTimer) return;
    setStatus("off");
    amHost = false;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (!stopped) tryHost();
    }, retryMs);
  }
  // 1단계: 방장 아이디 선점 시도
  function tryHost() {
    if (stopped) return;
    setStatus("connecting");
    destroyAll();
    var myGen = gen;
    var p = new PeerCtor(hostId, {});
    hostPeer = p;
    p.on("open", function () {
      if (stopped || myGen !== gen) { destroyPeer(p); return; }
      amHost = true;
      setStatus("on");
      log("직접 연결: 방장(허브) 담당 · 팀원 접속 대기");
    });
    p.on("connection", function (conn) {
      if (stopped || myGen !== gen) { try { conn.close(); } catch (e) {} return; }
      hostConns.push(conn);
      wireConn(conn);
    });
    p.on("error", function (err) {
      if (stopped || myGen !== gen) return;
      var t = err && err.type;
      if (t === "unavailable-id") {
        // 이미 방장이 있다: 클라이언트로 접속한다
        destroyPeer(p);
        if (hostPeer === p) hostPeer = null;
        tryClient();
      } else {
        // 네트워크·서버 문제: 잠시 후 재시도 (그동안 서버 중계가 동작한다)
        destroyPeer(p);
        if (hostPeer === p) hostPeer = null;
        scheduleReconnect();
      }
    });
  }
  // 2단계: 방장에게 클라이언트로 접속
  function tryClient() {
    if (stopped) return;
    setStatus("connecting");
    var myGen = gen;
    var p = new PeerCtor(myId + "-" + Math.random().toString(36).slice(2, 8), {});
    clientPeer = p;
    var myConn = null;
    var openTimer = null;
    p.on("open", function () {
      if (stopped || myGen !== gen) { destroyPeer(p); return; }
      var conn = p.connect(hostId, { reliable: true });
      clientConn = conn;
      myConn = conn;
      wireConn(conn);
      // 방장이 응답하지 않는 경우(비정상 종료로 흔적만 남은 경우) 무한 대기하지 않게 타임아웃
      openTimer = setTimeout(function () {
        if (stopped || myGen !== gen) return;
        if (clientConn !== myConn || myConn.open) return;
        log("직접 연결: 응답이 없어 잠시 후 다시 시도한다");
        clientConn = null; myConn = null;
        destroyPeer(p);
        if (clientPeer === p) clientPeer = null;
        scheduleReconnect();
      }, openTimeoutMs);
      conn.on("open", function () {
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        if (stopped || myGen !== gen) return;
        setStatus("on");
        log("직접 연결: 팀원과 WebRTC 데이터 통로 연결됨");
      });
    });
    p.on("error", function (err) {
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (stopped || myGen !== gen) return;
      if (myConn) { if (clientConn === myConn) clientConn = null; myConn = null; }
      destroyPeer(p);
      if (clientPeer === p) clientPeer = null;
      scheduleReconnect();
    });
  }
  return {
    start: function () { stopped = false; gen += 1; destroyAll(); tryHost(); },
    stop: function () {
      stopped = true; gen += 1;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      destroyAll();
      setStatus("off");
    },
    broadcast: function (body) {
      var payload = { from: myId, body: body };
      if (amHost) { sendTo(hostConns, payload); return true; }
      if (clientConn && clientConn.open) {
        try { clientConn.send(payload); return true; } catch (e) { return false; }
      }
      return false;
    },
    status: function () { return status; },
    isHost: function () { return amHost; },
  };
}
// ---------- P2P 직접 연결 (WebRTC) 끝 ----------

// ---------- 앱 ----------

export default function App() {
  const [started, setStarted] = useState(false);
  const [nickname, setNickname] = useState("");
  const [expertTopic, setExpertTopic] = useState("소주제 1");

  const [viewStep, setViewStep] = useState(1);

  // 단계 1: 서사 분석
  const [rawText, setRawText] = useState("");
  const [sentences, setSentences] = useState([]);
  const [openSentence, setOpenSentence] = useState(null);
  const [comments, setComments] = useState({}); // {index: [{side, text}]}
  const [draftSide, setDraftSide] = useState("주장");
  const [draftText, setDraftText] = useState("");
  const [topic, setTopic] = useState("");
  const [material, setMaterial] = useState("");
  const [fileName, setFileName] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);       // 방 팀원이 서사를 생성 중인가
  const [aiBusyBy, setAiBusyBy] = useState("");     // 생성 중인 팀원 이름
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
  // 팀 실시간 연결 상태 (소주제 기반 자동 방 · 서버 중계)
  const [isHost, setIsHost] = useState(false);
  const [roomConnected, setRoomConnected] = useState(false);
  const [roomMembers, setRoomMembers] = useState([]);
  const [sharedComments, setSharedComments] = useState([]);
  const [roomStatus, setRoomStatus] = useState("");
  const roomIdRef = useRef("");
  const relayIdRef = useRef("");
  const relayActiveRef = useRef(false);
  const relayGenRef = useRef(0);
  const relayBackoffRef = useRef(0);
  const relaySeqRef = useRef(0);
  const seenMidRef = useRef({});          // 이미 적용한 메시지 식별자 (P2P+서버 이중 전달 중복 제거)
  const seenMidListRef = useRef([]);      // 식별자 보존 순서 (오래된 것부터 정리)
  const p2pRef = useRef(null);            // P2P 직접 연결 계층
  const [p2pStatus, setP2pStatus] = useState("off"); // off(서버 중계만) | connecting | on(직접 연결)
  const pendingCommentsRef = useRef([]);  // 방금 보내서 아직 서버 목록에 올라오지 않은 내 코멘트
  const hostIdRef = useRef("");
  const lastHostStateRef = useRef(0);     // 방장이 마지막으로 상태를 뿌린 시각
  const lastActivityRef = useRef(0);      // 마지막으로 메시지를 주고받은 시각
  const presenceCountRef = useRef(-1);
  const isHostRef = useRef(false);
  const roomConnectedRef = useRef(false);
  const sentencesRef = useRef([]);
  const sharedRef = useRef({ sentences: [], sharedComments: [], members: [] });
  const syncKeyRef = useRef("");
  // 팀 방 중계 서버 주소: 배포된 사이트에서는 같은 주소의 함수를 자동으로 사용한다
  const relayEndpoint = (function () {
    try {
      var saved = window.localStorage.getItem("jigsawRelayEndpoint");
      if (saved) return saved;
    } catch (err) {}
    try {
      var h = window.location.hostname;
      if (h && h !== "localhost" && h.indexOf("127.0.0.1") === -1) {
        return window.location.origin + "/.netlify/functions/rooms";
      }
    } catch (err2) {}
    return "";
  })();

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
    setOpenSentence(null);
    pushLog("서사 확보 단계로 되돌아감");
  };
  const doSplit = function () {
    const ss = splitSentences(rawText);
    setSentences(ss);
    setComments({});
    setOpenSentence(null);
    if (isHost && roomConnected) {
      sharedRef.current.sentences = ss;
      hostSendState();
    }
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
  // 방 전체에 "서사 생성 중" 잠금 상태를 알린다 (이중 생성 방지)
  const broadcastBusy = function (on) {
    if (!roomConnected) return;
    if (isHost) {
      setAiBusy(!!on);
      setAiBusyBy(on ? (nickname || "학생") : "");
    }
    relayBroadcast({ type: "ai-loading", on: !!on, by: nickname || "학생" });
  };

  const generateWithAI = async function () {
    if (aiLoading || aiBusy) return;
    if (material.trim().length < 10) {
      setAiError("먼저 소스 자료를 넣어 주세요 (텍스트 붙여넣기 또는 파일 업로드).");
      return;
    }
    if (!apiEndpoint.trim()) {
      setAiError("AI 서버 주소를 찾을 수 없습니다. 배포된 사이트 주소로 접속해 주세요.");
      return;
    }
    broadcastBusy(true);
    setAiLoading(true);
    setAiError("");
    try {
      const out = await callMistralGenerate(apiEndpoint, topic, material);
      const ss = splitSentences(out);
      setRawText(out);
      setSentences(ss);
      setComments({});
      setOpenSentence(null);
      if (roomConnected) {
        if (isHost) {
          sharedRef.current.sentences = ss;
          hostSendState();
        } else {
          // 참가자가 만든 서사도 방장을 거쳐 모두에게 공유된다
          relayBroadcast({ type: "narrative", text: out, sentences: ss, by: nickname || "학생" });
        }
      }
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
    broadcastBusy(false);
  };

  // ---------- 팀 실시간 액션 (서버 중계 방식) ----------
  // 방장: 방 상태 전체를 모두에게 뿌린다 (완전 상태 동기화라 한 번 받으면 모두 같아진다)
  const hostSendState = function () {
    if (!relayActiveRef.current || !isHostRef.current) return;
    relayBroadcast({ type: "state", state: { sentences: sharedRef.current.sentences, members: sharedRef.current.members } });
    lastHostStateRef.current = Date.now();
  };

  // 서버에 요청 하나를 보낸다 (join/poll/send/leave)
  const relayPost = function (op, extra) {
    var payload = Object.assign({ op: op, roomId: roomIdRef.current, id: relayIdRef.current }, extra || {});
    return fetch(relayEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (!res.ok) { throw new Error("HTTP " + res.status); }
      return res.json();
    });
  };

  // 방의 모든 팀원에게 메시지를 뿌린다: P2P 직접 연결이 열려 있으면 즉시 전달하고,
  // 항상 서버 중계로도 함께 보낸다 (코멘트 방 기록 보존 + 직접 연결이 끊긴 팀원 전달)
  const relayBroadcast = function (body) {
    if (!relayActiveRef.current) return;
    relaySeqRef.current += 1;
    var b = Object.assign({}, body, {
      seq: Date.now() * 1000 + (relaySeqRef.current % 1000),
      mid: relayIdRef.current + "-" + Date.now().toString(36) + "-" + relaySeqRef.current,
    });
    lastActivityRef.current = Date.now();
    try { if (p2pRef.current) { p2pRef.current.broadcast(b); } } catch (e) {}
    try { relayPost("send", { body: b }).catch(function () {}); } catch (e) {}
  };

  // P2P 직접 연결 시작: 팀원과 WebRTC 통로가 열리면 메시지가 즉시 간다.
  // 브라우저가 라이브러리를 못 불러왔거나 연결이 안 되면 서버 중계만으로 계속 동작한다.
  const p2pStop = function () {
    if (p2pRef.current) { try { p2pRef.current.stop(); } catch (e) {} }
    p2pRef.current = null;
    setP2pStatus("off");
  };
  const p2pStart = function () {
    var PeerCtor = null;
    try { PeerCtor = window.Peer; } catch (e) {}
    if (!PeerCtor || !roomIdRef.current || !relayIdRef.current) return;
    p2pStop();
    try {
      p2pRef.current = makeP2P({
        roomId: roomIdRef.current,
        myId: relayIdRef.current,
        Peer: PeerCtor,
        onMsg: ingest,
        log: pushLog,
        onStatus: setP2pStatus,
      });
      p2pRef.current.start();
    } catch (e) { p2pRef.current = null; }
  };

  // 방장이 뿌린 서사 상태를 내 화면에 적용한다 (코멘트는 서버가 따로 내려주므로 여기서 다루지 않는다)
  const applyHostState = function (state) {
    sharedRef.current = {
      sentences: (state && state.sentences) || [],
      members: (state && state.members) || [],
      sharedComments: sharedRef.current.sharedComments,
    };
    setRoomMembers(((state && state.members) || []).slice());
    var hostSentences = (state && state.sentences) || [];
    if (hostSentences.length > 0) {
      var key = hostSentences.join("\n");
      if (key !== syncKeyRef.current) {
        syncKeyRef.current = key;
        setSentences(hostSentences.slice());
        setRawText(hostSentences.join(" "));
        setComments({});
        setOpenSentence(null);
        pushLog("방의 서사를 받아 문장 " + hostSentences.length + "개 동기화");
      }
    }
  };

  // 팀원의 서사를 내 화면에 적용한다 (문장이 바뀔 때만)
  const applyNarrative = function (text, ss, by) {
    var key = ss.join("\n");
    if (key === syncKeyRef.current) return;
    syncKeyRef.current = key;
    setSentences(ss.slice());
    setRawText(text || ss.join(" "));
    setComments({});
    setOpenSentence(null);
    pushLog("팀원 '" + by + "'의 서사를 받아 문장 " + ss.length + "개 동기화");
  };

  // 서버가 보관 중인 방 전체 코멘트 목록을 내 화면에 적용한다
  // (방장 중계가 아니라 서버가 방 단위로 내려주므로, 방장 기기 상태와 무관하게 항상 전원이 같은 목록을 본다)
  const applyRoomComments = function (list) {
    var seen = {};
    var out = [];
    (list || []).forEach(function (c) {
      var cc = c && c.cmt ? c.cmt : c;
      if (!cc || seen[cc.id]) return;
      seen[cc.id] = true;
      if (typeof cc.ts !== "number") { cc.ts = (c && c.ts) || 0; }
      out.push(cc);
    });
    out.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    // 방금 보내서 아직 서버 목록에 반영되지 않은 내 코멘트는 화면에서 사라지지 않게 살린다
    var keep = [];
    pendingCommentsRef.current.forEach(function (p) {
      if (!seen[p.id] && Date.now() - (p.ts || 0) < 20000) { keep.push(p); out.push(p); }
    });
    pendingCommentsRef.current = keep;
    setSharedComments(out);
  };

  // 메시지 하나를 적용한다. P2P(직접 연결)와 서버 중계 양쪽으로 같은 메시지가 올 수 있어서
  // 메시지 식별자(mid)로 중복을 걸러낸다.
  const ingest = function (from, body) {
    if (!body || !body.type) return;
    if (body.mid) {
      if (seenMidRef.current[body.mid]) return;
      seenMidRef.current[body.mid] = true;
      seenMidListRef.current.push(body.mid);
      if (seenMidListRef.current.length > 400) {
        var old = seenMidListRef.current.splice(0, 200);
        for (var i = 0; i < old.length; i++) { delete seenMidRef.current[old[i]]; }
      }
    }
    if (body.type === "state" && body.state) {
      // 현재 방장이 뿌린 상태만 적용한다 (방장이 바뀌는 순간의 옛 상태는 무시)
      if (!hostIdRef.current || from === hostIdRef.current) { applyHostState(body.state); }
    } else if (body.type === "narrative") {
      if (body.sentences && body.sentences.length > 0) {
        applyNarrative(body.text, body.sentences, body.by || "학생");
        if (isHostRef.current) {
          sharedRef.current.sentences = body.sentences;
          hostSendState();
        }
      }
    } else if (body.type === "ai-loading") {
      setAiBusy(!!body.on);
      setAiBusyBy(body.on ? (body.by || "") : "");
    }
    lastActivityRef.current = Date.now();
  };

  // poll로 받은 메시지들을 순서대로 적용한다
  const applyMsgs = function (msgs) {
    (msgs || []).forEach(function (m) {
      if (!m || !m.from || !m.body) return;
      ingest(m.from, m.body);
    });
  };

  // 멤버 목록 갱신: 방장(첫 입장자)이 누구인지 정하고, 필요하면 상태를 다시 뿌린다
  const applyPresence = function (members) {
    var prevCount = presenceCountRef.current;
    presenceCountRef.current = members.length;
    setRoomMembers(members.map(function (m) { return { name: m.name, topic: m.topic }; }));
    if (members.length === 0) return;
    var nowHost = members[0].id === relayIdRef.current;
    var wasHost = isHostRef.current;
    if (nowHost !== wasHost) {
      isHostRef.current = nowHost;
      setIsHost(nowHost);
      if (nowHost) { pushLog("같은 소주제 방의 방장입니다 (첫 입장자) · 방 상태를 모두에게 공유"); }
    }
    if (nowHost && (nowHost !== wasHost || members.length !== prevCount)) {
      // 방장이 되었거나 멤버 구성이 바뀌었다: 완전 상태를 다시 뿌린다
      var cur = sharedRef.current;
      sharedRef.current = {
        sentences: (cur.sentences && cur.sentences.length > 0) ? cur.sentences : sentencesRef.current.slice(),
        sharedComments: (cur.sharedComments || []).slice(),
        members: members.map(function (m) { return { name: m.name, topic: m.topic }; }),
      };
      hostSendState();
    }
  };

  // 폴링 한 번: 심박을 보내고 기다린다. 서버는 새 소식(메시지·코멘트·멤버 변동)이 생기면 즉시,
  // 아니면 최대 8초 후에 응답한다. 덕분에 요청 수는 줄고 전달 속도는 실시간에 가깝다.
  const pollOnce = function (gen) {
    if (!relayActiveRef.current || relayGenRef.current !== gen) return;
    relayPost("poll", { wait: 8000 }).then(function (r) {
      if (!relayActiveRef.current || relayGenRef.current !== gen) return;
      if (r && r.rejoin) {
        // 심박이 한참 끊겨 내 기록이 만료되었다: 다시 입장한다
        relayGenRef.current += 1;
        relayJoin(roomIdRef.current);
        return;
      }
      relayBackoffRef.current = 0;
      hostIdRef.current = (r && r.hostId) || "";
      if (!roomConnectedRef.current) {
        roomConnectedRef.current = true;
        setRoomConnected(true);
        setRoomStatus("");
        pushLog("소주제 방 연결됨 · 같은 소주제 팀원과 자동으로 동기화");
      }
      applyPresence((r && r.members) || []);
      applyMsgs((r && r.msgs) || []);
      if (r && r.comments) { applyRoomComments(r.comments); }
      if (isHostRef.current && Date.now() - lastHostStateRef.current > 15000) {
        hostSendState();
      }
      scheduleNext(gen, 0);
    }).catch(function () {
      if (!relayActiveRef.current || relayGenRef.current !== gen) return;
      relayBackoffRef.current += 1;
      if (relayBackoffRef.current > 5) {
        // 끊긴 채로 오래 지나도 포기하지 않고 계속 시도한다 (네트워크가 돌아오면 자동 회복)
        roomConnectedRef.current = false;
        setRoomConnected(false);
        setRoomStatus("서버와 연결이 끊겼습니다. 연결이 돌아오면 자동으로 다시 붙습니다...");
        scheduleNext(gen, 8000);
        return;
      }
      setRoomStatus("연결이 불안정해 자동으로 다시 시도합니다 (" + relayBackoffRef.current + "/5)...");
      scheduleNext(gen, 1000 * relayBackoffRef.current);
    });
  };

  // 다음 폴링 예약: 요청 간 간격만 짧게 둔다 (실제 대기는 서버가 롱폴링으로 처리)
  const scheduleNext = function (gen, forceDelay) {
    var delay = forceDelay || 250;
    setTimeout(function () { pollOnce(gen); }, delay);
  };

  // 방에 입장한다 (재접속이면 첫 입장 순서는 그대로 유지된다)
  const relayJoin = function (roomId) {
    if (!relayEndpoint) {
      setRoomStatus("배포된 사이트 주소로 접속하면 팀 연결이 자동으로 켜집니다.");
      return;
    }
    roomIdRef.current = roomId;
    if (!relayIdRef.current) {
      try {
        // 탭마다 고유 아이디: 같은 브라우저에서 두 창을 띄워 테스트해도 서로 다른 팀원으로 인식된다
        var pid = window.sessionStorage.getItem("jigsawPid");
        if (!pid) {
          pid = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          window.sessionStorage.setItem("jigsawPid", pid);
        }
        relayIdRef.current = pid;
      } catch (e) {
        relayIdRef.current = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      }
    }
    relayActiveRef.current = true;
    relayGenRef.current += 1;
    var gen = relayGenRef.current;
    setRoomStatus("같은 소주제(" + expertTopic + ")의 팀 방에 접속하는 중...");
    relayPost("join", { name: nickname || "학생", topic: expertTopic }).then(function () {
      if (!relayActiveRef.current || relayGenRef.current !== gen) return;
      relayBackoffRef.current = 0;
      p2pStart();
      pollOnce(gen);
    }).catch(function () {
      if (!relayActiveRef.current || relayGenRef.current !== gen) return;
      relayBackoffRef.current += 1;
      if (relayBackoffRef.current > 5) {
        setRoomStatus("방에 접속하지 못했습니다. 계속 자동으로 시도합니다...");
        setTimeout(function () { relayJoin(roomId); }, 8000);
        return;
      }
      setRoomStatus("방 접속이 지연되어 자동으로 다시 시도합니다 (" + relayBackoffRef.current + "/5)...");
      setTimeout(function () { relayJoin(roomId); }, 1000 * relayBackoffRef.current);
    });
  };

  // 학습을 시작하면 선택한 소주제의 방에 자동으로 들어간다 (첫 입장자가 방장이 된다)
  const autoRoom = function () {
    relayJoin(roomIdForTopic(expertTopic));
  };

  // "다시 연결": 폴링을 끊고 방에 처음부터 다시 접속한다 (공유된 방 상태는 유지)
  const reconnectRoom = function () {
    relayActiveRef.current = false;
    p2pStop();
    relayGenRef.current += 1;
    relayBackoffRef.current = 0;
    roomConnectedRef.current = false;
    isHostRef.current = false;
    setIsHost(false);
    setRoomConnected(false);
    autoRoom();
  };

  const leaveRoom = function () {
    relayActiveRef.current = false;
    relayGenRef.current += 1;
    p2pStop();
    try { relayPost("leave", {}).catch(function () {}); } catch (e) {}
    sharedRef.current = { sentences: [], sharedComments: [], members: [] };
    syncKeyRef.current = "";
    seenMidRef.current = {};
    seenMidListRef.current = [];
    pendingCommentsRef.current = [];
    hostIdRef.current = "";
    presenceCountRef.current = -1;
    isHostRef.current = false;
    roomConnectedRef.current = false;
    setIsHost(false);
    setRoomConnected(false);
    setRoomMembers([]);
    setSharedComments([]);
    setRoomStatus("");
    pushLog("팀 연결 종료");
  };

  // 학습을 시작하면 선택한 소주제의 방에 자동으로 들어간다.
  useEffect(function () {
    if (started) {
      autoRoom();
    }
  }, [started]);

  // 로컬 서사를 항상 참조로 유지한다 (방장 승계 등 비동기 흐름에서 최신 값을 쓰기 위해)
  useEffect(function () {
    sentencesRef.current = sentences;
  }, [sentences]);

  // 탭을 닫거나 새로고침할 때 서버에 즉시 퇴장을 알린다 (멤버 목록에 남지 않게)
  useEffect(function () {
    var h = function () {
      if (!relayActiveRef.current || !relayIdRef.current || !roomIdRef.current || !relayEndpoint) return;
      try {
        var payload = JSON.stringify({ op: "leave", roomId: roomIdRef.current, id: relayIdRef.current });
        if (navigator.sendBeacon) {
          navigator.sendBeacon(relayEndpoint, new Blob([payload], { type: "application/json" }));
        } else {
          fetch(relayEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(function () {});
        }
      } catch (e) {}
    };
    window.addEventListener("pagehide", h);
    window.addEventListener("beforeunload", h);
    return function () {
      window.removeEventListener("pagehide", h);
      window.removeEventListener("beforeunload", h);
    };
  }, []);
  const addComment = function (idx) {
    if (!draftText.trim()) return;
    const cmt = { id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), idx: idx, side: draftSide, text: draftText, author: nickname || "학생", ts: Date.now() };
    setComments(function (prev) {
      const next = Object.assign({}, prev);
      const list = (next[idx] || []).concat([{ side: draftSide, text: draftText }]);
      next[idx] = list;
      return next;
    });
    if (roomConnected) {
      // 내 화면에는 즉시 올리고, 서버가 방 기록으로 보관해 전원에게 (롱폴링으로 즉시) 전달한다
      pendingCommentsRef.current = pendingCommentsRef.current.concat([cmt]);
      setSharedComments(function (cur) { return cur.concat([cmt]); });
      relayBroadcast({ type: "comment", comment: cmt });
    }
    pushLog("문장 " + (idx + 1) + "에 " + draftSide + " 코멘트 작성");
    setDraftText("");
  };
  const selectSentence = function (idx) {
    setOpenSentence(function (cur) { return cur === idx ? null : idx; });
  };

  // ---------- 단계 3 액션 ----------
  const moveHome = function () {
    setMovedHome(true);
    setViewStep(4);
    pushLog("원모둠 이동: " + homeGroup);
  };

  // ---------- 단계 5 액션 ----------
  const submit = function () {
    setSubmitted(true);
    pushLog("학습지 제출 완료");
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
            학습을 시작하면 선택한 소주제의 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 친구들과 자동으로 연결됩니다.
          </div>
          <div className="space-y-4">
            <div>
              <label className="text-xs font-semibold text-slate-600">닉네임</label>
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
            <button onClick={function () { setStarted(true); pushLog((nickname || "학생") + " 시작 · 전문가 그룹: " + expertTopic); }}
              className="w-full bg-indigo-600 text-white font-bold py-2.5 rounded-md hover:bg-indigo-700 text-sm">
              학습 시작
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
            onBack={function () { setViewStep(4); }} />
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
                      <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 rounded-full px-2 py-0.5">
                        {(isHost ? "방장 · " : "") + expertTopic + " · " + roomMembers.length + "명"}
                      </span>
                    )}
                    {roomConnected && (
                      <span className={"text-[10px] font-bold rounded-full px-2 py-0.5 " + (p2pStatus === "on" ? "text-indigo-600 bg-indigo-50" : "text-slate-500 bg-slate-100")}>
                        {p2pStatus === "on" ? "직접 연결 ✓ 즉시 전달" : (p2pStatus === "connecting" ? "직접 연결 시도 중 · 서버 중계 병행" : "서버 중계 · 안전 모드")}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 mb-3">학습을 시작하면 "{expertTopic}" 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 팀원들과 서사와 주장·반박 코멘트가 자동으로 공유됩니다. 가능하면 팀원끼리 직접 연결(WebRTC)로 즉시 전달하고, 직접 연결이 안 되는 환경에서는 서버 중계로 자동 전환됩니다 (기능은 동일). 방에서 누군가 AI 서사를 생성하면 다른 팀원은 그동안 생성을 할 수 없고, 완료된 서사는 모두에게 자동 공유됩니다. 연결이 끊기면 자동으로 다시 이어 붙습니다.</p>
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
                      <button onClick={generateWithAI} disabled={aiLoading || aiBusy}
                        className={"text-xs font-bold px-4 py-2 rounded-md " + ((aiLoading || aiBusy) ? "bg-indigo-300 text-white cursor-not-allowed" : "bg-indigo-600 text-white hover:bg-indigo-700")}>
                        {aiLoading ? "AI 서사 생성 중..." : aiBusy ? "서사 생성 중 (" + (aiBusyBy || "팀원") + ")" : "AI 서사 생성"}
                      </button>
                    </div>
                    {aiBusy && !aiLoading && <div className="text-[10px] text-slate-500 mt-1">팀원이 AI 서사를 생성하는 중입니다. 완료되면 자동으로 공유됩니다.</div>}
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
                        const list = comments[idx] || [];
                        const open = openSentence === idx;
                        return (
                          <div key={idx} className="px-4 py-3">
                            <button onClick={function () { selectSentence(idx); }} className="flex items-start gap-2 text-left w-full">
                              <span className="text-[10px] font-mono text-slate-400 mt-0.5 shrink-0">{idx + 1}</span>
                              <span className="text-sm text-slate-800 flex-1">{s}</span>
                              {list.length > 0 && <span className="text-[10px] font-bold text-indigo-600 shrink-0">✓ {list.length}</span>}
                            </button>
                            {open && (
                              <div className="mt-2 pl-6 space-y-2">
                                {list.map(function (cm, i) {
                                  const cls = cm.side === "주장"
                                    ? "bg-indigo-50 border-indigo-200 text-indigo-800"
                                    : "bg-amber-50 border-amber-200 text-amber-800";
                                  return (
                                    <div key={i} className={"text-xs border rounded-md px-3 py-2 " + cls}>
                                      <b>{cm.side}</b> · {cm.text}
                                    </div>
                                  );
                                })}
                                <div className="flex gap-1.5">
                                  {["주장", "반박"].map(function (sd) {
                                    const on = draftSide === sd;
                                    return (
                                      <button key={sd} onClick={function () { setDraftSide(sd); }}
                                        className={"px-2.5 py-1 rounded-md text-[11px] font-bold border " + (on
                                          ? (sd === "주장" ? "bg-indigo-600 text-white border-indigo-600" : "bg-amber-500 text-white border-amber-500")
                                          : "bg-white text-slate-500 border-slate-300")}>
                                        {sd}
                                      </button>
                                    );
                                  })}
                                </div>
                                <div className="flex gap-2">
                                  <input value={draftText} onChange={function (e) { setDraftText(e.target.value); }}
                                    placeholder={draftSide === "주장" ? "이 문장에서 주장할 점을 쓰기" : "다른 주장에 대한 반박을 쓰기"}
                                    className="flex-1 text-xs border border-slate-300 rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                                  <button onClick={function () { addComment(idx); }} className="text-xs font-bold bg-slate-800 text-white px-3 rounded-md hover:bg-slate-700">작성</button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 팀 공유 논의 피드 */}
                {(roomConnected || sharedComments.length > 0) && (
                  <div className="bg-white border border-indigo-200 rounded-lg p-4">
                    <div className="text-sm font-bold text-slate-900 mb-2">함께 논의하기 · 우리 팀의 주장·반박</div>
                    {sharedComments.length === 0 ? (
                      <p className="text-[11px] text-slate-500">문장을 선택해 코멘트를 달면 팀원 화면에 실시간으로 나타납니다. 팀원이 단 코멘트도 여기에 모입니다.</p>
                    ) : (
                      <div className="space-y-2 max-h-56 overflow-y-auto">
                        {sharedComments.map(function (c, i) {
                          return (
                            <div key={i} className="flex items-start gap-2 border-b border-slate-100 pb-2 last:border-0">
                              <span className={"text-[10px] font-bold shrink-0 px-1.5 py-0.5 rounded " + (c.side === "주장" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700")}>{c.side}</span>
                              <div className="text-xs min-w-0">
                                <span className="font-bold text-slate-700">{c.author}</span>
                                <span className="text-slate-400"> · 문장 {c.idx + 1}</span>
                                <div className="text-slate-600 break-words">{c.text}</div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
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
                            return <div key={i} className="text-slate-500">· {cm.side}: {cm.text}</div>;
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
                <button onClick={submit} disabled={reflection.trim().length === 0}
                  className={"mt-3 text-xs font-bold px-4 py-2 rounded-md " + (reflection.trim().length > 0 ? "bg-emerald-600 text-white hover:bg-emerald-700" : "bg-slate-200 text-slate-400")}>
                  학습지 제출
                </button>
                <div className="text-[11px] text-slate-400 mt-2">감상, 코멘트, 수정 서사, 공통점·차이점, 활동 기록이 함께 제출됩니다.</div>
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
  const { nickname, expertTopic, homeGroup, sentences, comments, revision, peers, commons, diffs, reflection, onBack } = props;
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
                  return <div key={i}>· {cm.side}: {cm.text}</div>;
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
      <button onClick={onBack} className="text-xs font-bold text-slate-600 bg-white border border-slate-300 rounded-md px-4 py-2 hover:border-indigo-400">← 단계로 돌아가 수정</button>
    </div>
  );
}
