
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

// ---------- 팀 실시간 연결 (클라이언트 간 직접 통신, WebRTC DataChannel) ----------
// 연결 성립에만 공용 시그널링 서버를 이용하고, 이후 모든 데이터는 클라이언트끼리 직접 주고받습니다.

const PEER_SCRIPT_URL = "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js";

function loadPeerLib(callback) {
  if (typeof window === "undefined" || !window.document) { callback(false); return; }
  if (window.Peer) { callback(true); return; }
  var existing = window.document.getElementById("peerjs-lib");
  if (existing) {
    existing.addEventListener("load", function () { callback(!!window.Peer); });
    existing.addEventListener("error", function () { callback(false); });
    return;
  }
  var s = window.document.createElement("script");
  s.id = "peerjs-lib";
  s.src = PEER_SCRIPT_URL;
  s.onload = function () { callback(!!window.Peer); };
  s.onerror = function () { callback(false); };
  window.document.head.appendChild(s);
}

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
  // 팀 실시간 연결 상태 (소주제 기반 자동 방)
  const [isHost, setIsHost] = useState(false);
  const [roomConnected, setRoomConnected] = useState(false);
  const [roomMembers, setRoomMembers] = useState([]);
  const [sharedComments, setSharedComments] = useState([]);
  const [roomStatus, setRoomStatus] = useState("");
  const peerRef = useRef(null);
  const roomRetryRef = useRef(0);
  const roomIdRef = useRef("");
  const connNameMapRef = useRef({});
  const connsRef = useRef([]);
  const hostConnRef = useRef(null);
  const sharedRef = useRef({ sentences: [], sharedComments: [], members: [] });
  const syncKeyRef = useRef("");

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
      hostBroadcastState();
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
    var msg = { type: "ai-loading", on: !!on, by: nickname || "학생" };
    if (isHost) {
      setAiBusy(!!on);
      setAiBusyBy(on ? (nickname || "학생") : "");
      connsRef.current.forEach(function (c) { try { c.send(msg); } catch (e) {} });
    } else if (hostConnRef.current) {
      try { hostConnRef.current.send(msg); } catch (e) {}
    }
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
          hostBroadcastState();
        } else if (hostConnRef.current) {
          // 참가자가 만든 서사도 방장을 거쳐 모두에게 공유된다
          try { hostConnRef.current.send({ type: "narrative", text: out, sentences: ss, by: nickname || "학생" }); } catch (e) {}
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

  // ---------- 팀 실시간 액션 (방장: 중계 허브, 참가자: 방장과 직접 연결) ----------
  const hostBroadcastState = function () {
    var msg = { type: "state", state: sharedRef.current };
    connsRef.current.forEach(function (c) {
      try { c.send(msg); } catch (e) {}
    });
  };

  const hostRemoveConn = function (conn) {
    connsRef.current = connsRef.current.filter(function (c) { return c !== conn; });
    var name = connNameMapRef.current[conn.id];
    if (name) {
      delete connNameMapRef.current[conn.id];
      sharedRef.current.members = sharedRef.current.members.filter(function (m) { return m.name !== name; });
      setRoomMembers(sharedRef.current.members.slice());
      // 끊긴 팀원이 서사 생성 중이었을 수 있으니 잠금을 푼다
      setAiBusy(false);
      setAiBusyBy("");
      var unlock = { type: "ai-loading", on: false, by: "" };
      connsRef.current.forEach(function (c) { try { c.send(unlock); } catch (e) {} });
      pushLog("팀원 '" + name + "' 연결 종료");
    }
    hostBroadcastState();
  };

  const hostHandleData = function (d, conn) {
    if (!d || !d.type) return;
    if (d.type === "hello") {
      if (conn) { connNameMapRef.current[conn.id] = d.name; }
      sharedRef.current.members = sharedRef.current.members.concat([{ name: d.name, topic: d.topic }]);
      setRoomMembers(sharedRef.current.members.slice());
      hostBroadcastState();
      pushLog("팀원 '" + d.name + "' 방 참가");
    } else if (d.type === "comment") {
      sharedRef.current.sharedComments = sharedRef.current.sharedComments.concat([d.comment]);
      setSharedComments(sharedRef.current.sharedComments.slice());
      hostBroadcastState();
    } else if (d.type === "narrative") {
      // 참가자가 생성한 서사도 방 전체에 공유한다
      if (d.sentences && d.sentences.length > 0) {
        sharedRef.current.sentences = d.sentences;
        var key = d.sentences.join("\n");
        if (key !== syncKeyRef.current) {
          syncKeyRef.current = key;
          setSentences(d.sentences.slice());
          setRawText(d.text || d.sentences.join(" "));
          setComments({});
          setOpenSentence(null);
          pushLog("팀원 '" + (d.by || "학생") + "'의 서사를 받아 문장 " + d.sentences.length + "개 동기화");
        }
        hostBroadcastState();
      }
    } else if (d.type === "ai-loading") {
      setAiBusy(!!d.on);
      setAiBusyBy(d.on ? (d.by || "") : "");
      // 보낸 사람 외의 모든 팀원에게 전달한다
      connsRef.current.forEach(function (c) {
        if (conn && c === conn) return;
        try { c.send({ type: "ai-loading", on: !!d.on, by: d.by }); } catch (e) {}
      });
    }
  };

  const memberHandleData = function (d) {
    if (!d || !d.type) return;
    if (d.type === "state" && d.state) {
      sharedRef.current = d.state;
      setRoomMembers((d.state.members || []).slice());
      setSharedComments((d.state.sharedComments || []).slice());
      var hostSentences = d.state.sentences || [];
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
    } else if (d.type === "ai-loading") {
      setAiBusy(!!d.on);
      setAiBusyBy(d.on ? (d.by || "") : "");
    }
  };

  // 방 연결 실패 시 자동 재시도 (최대 3회). 2번째부터는 방장 역할도 번갈아 시도해 유령 방이나 늦은 방장에 대비한다.
  const roomRetry = function (reason) {
    // 이전 시도에서 남은 연결을 먼저 정리한다 (공유된 방 상태는 그대로 둔다)
    try { if (hostConnRef.current) { hostConnRef.current.close(); } } catch (e) {}
    connsRef.current.forEach(function (c) { try { c.close(); } catch (e) {} });
    try { if (peerRef.current) { peerRef.current.destroy(); } } catch (e) {}
    connsRef.current = [];
    connNameMapRef.current = {};
    hostConnRef.current = null;
    peerRef.current = null;
    setRoomConnected(false);
    roomRetryRef.current += 1;
    if (roomRetryRef.current > 3) {
      roomRetryRef.current = 0;
      setRoomStatus(reason + " 자동 재시도에도 연결하지 못했습니다. '다시 연결' 버튼을 눌러 주세요.");
      return;
    }
    setRoomStatus(reason + " 자동으로 다시 시도합니다 (" + roomRetryRef.current + "/3)...");
    pushLog("방 연결 재시도: " + reason);
    var useHost = roomRetryRef.current >= 2;
    setTimeout(function () {
      if (useHost) { becomeHost(roomIdRef.current); } else { connectAsMember(roomIdRef.current); }
    }, 1500);
  };

  const becomeHost = function (roomId) {
    loadPeerLib(function (ok) {
      if (!ok) {
        setRoomStatus("이 환경에서는 실시간 연결 모듈을 불러올 수 없습니다. Netlify에 배포한 뒤 사용해 주세요.");
        return;
      }
      var opened = false;
      var peer = null;
      try {
        peer = new window.Peer(roomId);
        peerRef.current = peer;
        var watchdog = setTimeout(function () {
          if (!opened) {
            try { peer.destroy(); } catch (e2) {}
            roomRetry("방 개설이 지연되어.");
          }
        }, 10000);
        peer.on("open", function () {
          opened = true;
          clearTimeout(watchdog);
          roomRetryRef.current = 0;
          setIsHost(true);
          setRoomConnected(true);
          setRoomStatus("");
          // 이미 공유된 방 상태가 있으면 그대로 이어받는다 (방장이 바뀌어도 서사·코멘트가 사라지지 않게)
          var cur = sharedRef.current;
          var members = (cur.members || []).slice();
          var me = nickname || "학생";
          var hasMe = members.some(function (m) { return m.name === me; });
          if (!hasMe) { members = members.concat([{ name: me, topic: expertTopic }]); }
          sharedRef.current = {
            sentences: (cur.sentences && cur.sentences.length > 0) ? cur.sentences : sentences.slice(),
            sharedComments: (cur.sharedComments || []).slice(),
            members: members,
          };
          setRoomMembers(members.slice());
          pushLog("소주제 방 개설 · 같은 소주제를 선택한 팀원이 자동으로 들어옵니다");
        });
        peer.on("connection", function (conn) {
          connsRef.current = connsRef.current.concat([conn]);
          conn.on("open", function () { hostBroadcastState(); });
          conn.on("data", function (d) { hostHandleData(d, conn); });
          conn.on("error", function () { hostRemoveConn(conn); });
          conn.on("close", function () { hostRemoveConn(conn); });
        });
        peer.on("disconnected", function () {
          // 시그널링 서버와 끊기면 스스로 다시 붙는다 (방장이 오래 대기할 때 새 팀원이 못 들어오는 것을 막는다)
          try { peer.reconnect(); } catch (e2) {}
        });
        peer.on("error", function (e) {
          if (e && e.type === "unavailable-id") {
            // 누군가 이 소주제 방의 방장이다: 참가자로 접속한다
            clearTimeout(watchdog);
            try { peer.destroy(); } catch (e2) {}
            peerRef.current = null;
            connsRef.current = [];
            connNameMapRef.current = {};
            if (opened) {
              // 내가 방장이었는데 아이디를 다른 사람이 이어받았다: 그 방에 참가자로 다시 붙는다
              opened = false;
              setIsHost(false);
              setRoomConnected(false);
            }
            connectAsMember(roomId);
          } else if (!opened) {
            opened = true;
            clearTimeout(watchdog);
            try { peer.destroy(); } catch (e2) {}
            peerRef.current = null;
            roomRetry("방 개설 실패(" + (e && e.type ? e.type : "오류") + ").");
          }
        });
      } catch (e) {
        roomRetry("방 개설 실패.");
      }
    });
  };

  const connectAsMember = function (roomId) {
    loadPeerLib(function (ok) {
      if (!ok) {
        setRoomStatus("이 환경에서는 실시간 연결 모듈을 불러올 수 없습니다. Netlify에 배포한 뒤 사용해 주세요.");
        return;
      }
      var settled = false;
      var watchdog = null;
      var peer = null;
      var fail = function (reason) {
        if (settled) return;
        settled = true;
        if (watchdog) { clearTimeout(watchdog); }
        try { if (peer) { peer.destroy(); } } catch (e2) {}
        roomRetry(reason);
      };
      try {
        peer = new window.Peer();
        peerRef.current = peer;
        peer.on("open", function () {
          var conn = peer.connect(roomId, { reliable: true });
          hostConnRef.current = conn;
          conn.on("open", function () {
            settled = true;
            if (watchdog) { clearTimeout(watchdog); }
            roomRetryRef.current = 0;
            setIsHost(false);
            setRoomConnected(true);
            setRoomStatus("");
            try { conn.send({ type: "hello", name: nickname || "학생", topic: expertTopic }); } catch (e) {}
            pushLog("소주제 방 자동 참가");
          });
          conn.on("data", memberHandleData);
          conn.on("error", function () {
            if (!settled) { fail("연결 오류."); return; }
            setRoomStatus("방장과의 연결에 문제가 생겼습니다. 자동으로 다시 연결합니다...");
            roomRetry("방장과의 연결 오류.");
          });
          conn.on("close", function () {
            if (!settled) { fail("연결이 끊어져."); return; }
            // 방장이 탭을 닫거나 나갔으면 자동으로 다시 방을 찾는다 (이 과정에서 방장 역할을 이어받을 수도 있다)
            setRoomStatus("방장과의 연결이 끊어졌습니다. 자동으로 다시 연결합니다...");
            roomRetry("방장과의 연결이 끊어져.");
          });
          watchdog = setTimeout(function () {
            if (!settled) { fail("연결이 늦어져."); }
          }, 10000);
        });
        peer.on("disconnected", function () {
          // 시그널링 서버와 끊기면 스스로 다시 붙는다
          try { peer.reconnect(); } catch (e2) {}
        });
        peer.on("error", function (e) {
          var t = e && e.type ? e.type : "";
          if (t === "peer-unavailable") {
            // 아직 이 소주제의 방이 없다: 내가 방장이 된다
            if (settled) return;
            settled = true;
            if (watchdog) { clearTimeout(watchdog); }
            try { peer.destroy(); } catch (e2) {}
            becomeHost(roomId);
          } else {
            fail("연결 실패(" + (t || "오류") + ").");
          }
        });
      } catch (e) {
        fail("연결 실패.");
      }
    });
  };

  // 학습을 시작하면 선택한 소주제의 방에 자동으로 들어간다 (방이 없으면 방장이 된다)
  const autoRoom = function () {
    var roomId = roomIdForTopic(expertTopic);
    roomIdRef.current = roomId;
    setRoomStatus("같은 소주제(" + expertTopic + ")의 팀 방을 찾는 중...");
    connectAsMember(roomId);
  };

  // "다시 연결": 남은 연결을 정리하고 방을 처음부터 다시 찾는다 (공유된 방 상태는 유지)
  const reconnectRoom = function () {
    try { if (hostConnRef.current) { hostConnRef.current.close(); } } catch (e) {}
    connsRef.current.forEach(function (c) { try { c.close(); } catch (e) {} });
    try { if (peerRef.current) { peerRef.current.destroy(); } } catch (e) {}
    connsRef.current = [];
    connNameMapRef.current = {};
    hostConnRef.current = null;
    peerRef.current = null;
    roomRetryRef.current = 0;
    setIsHost(false);
    setRoomConnected(false);
    autoRoom();
  };

  const leaveRoom = function () {
    try { if (hostConnRef.current) { hostConnRef.current.close(); } } catch (e) {}
    connsRef.current.forEach(function (c) { try { c.close(); } catch (e) {} });
    try { if (peerRef.current) { peerRef.current.destroy(); } } catch (e) {}
    connsRef.current = [];
    connNameMapRef.current = {};
    hostConnRef.current = null;
    peerRef.current = null;
    roomRetryRef.current = 0;
    sharedRef.current = { sentences: [], sharedComments: [], members: [] };
    syncKeyRef.current = "";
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

  // 탭을 닫거나 새로고침할 때 피어를 즉시 정리한다 (방 아이디가 서버에 남아 다음 팀원의 참가를 막는 것을 방지)
  useEffect(function () {
    var h = function () {
      try { if (peerRef.current) { peerRef.current.destroy(); } } catch (e) {}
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
    const cmt = { idx: idx, side: draftSide, text: draftText, author: nickname || "학생" };
    setComments(function (prev) {
      const next = Object.assign({}, prev);
      const list = (next[idx] || []).concat([{ side: draftSide, text: draftText }]);
      next[idx] = list;
      return next;
    });
    if (roomConnected) {
      if (isHost) {
        sharedRef.current.sharedComments = sharedRef.current.sharedComments.concat([cmt]);
        setSharedComments(sharedRef.current.sharedComments.slice());
        hostBroadcastState();
      } else if (hostConnRef.current) {
        try { hostConnRef.current.send({ type: "comment", comment: cmt }); } catch (e) {}
      }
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
            학습을 시작하면 선택한 소주제의 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 친구들과 실시간으로 연결됩니다.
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
                  </div>
                  <p className="text-[11px] text-slate-500 mb-3">학습을 시작하면 "{expertTopic}" 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 팀원들과 서사와 주장·반박 코멘트가 실시간으로 공유됩니다. 방에서 누군가 AI 서사를 생성하면 다른 팀원은 그동안 생성을 할 수 없고, 완료된 서사는 모두에게 자동 공유됩니다. 연결이 끊기면 자동으로 다시 이어 붙습니다.</p>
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
