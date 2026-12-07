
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

// 연결 서버(편지함) 주소: 배포된 사이트에서 같은 주소의 함수가 자동으로 쓰인다 (설정 불필요)
function roomsEndpoint() {
  try {
    var h = window.location.hostname;
    if (h && h !== "localhost" && h.indexOf("127.0.0.1") === -1) {
      return window.location.origin + "/.netlify/functions/rooms";
    }
  } catch (e) {}
  return "";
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

// ---------- 팀원 간 직접 연결 (WebRTC + 우리 서버 시그널링) 시작 ----------
// 팀원끼리 브라우저 직접 데이터 통로(WebRTC)로만 학습 내용(서사·코멘트·생성 잠금)을 주고받는다.
// 외부 공용 시그널링 서비스는 쓰지 않는다. 연결을 성립하기 위한 연락 메시지(연결 제안·수락·
// 경로 후보)만 우리 Netlify 함수(rooms) 편지함으로 교환한다. 이 경로는 학교 네트워크에서도
// 항상 동작했다. 연결이 성립되면 학습 내용은 기기 간 직접 통로로 즉시 흐른다(중계 단계 없음).
//
// 연결 규칙:
// - 서버 presence(살아있는 멤버 목록)의 첫 입장자가 방 허브(방장)다. 서버이므로 모두 같은 값을 본다.
// - 허브가 아닌 팀원은 허브에게 직접 연결을 시작한다(제안 → 수락 → 통로 개설).
// - 허브는 팀원 목록과 방 상태(서사·코멘트·잠금)를 관리한다. 새 팀원이 들어오면 웰컴 메시지로
//   지나온 내용 전체를 한 번에 내려준다.
// - 허브가 사라지면 서버 presence가 다음 첫 입장자를 허브로 알려주고, 팀원들은 자동으로 새
//   허브에 다시 직접 연결된다.
// - 4초마다 서로 핑을 보내고 16초 이상 응답이 없는 연결만 끊고 다시 잇는다.
//
// ---- 다음에 개발할 것 (RTC 개선 예정 · 지금은 동작하는 코드를 먼저 정리만 해 둠) ----
// 1) TURN 중계 서버: 기기 간 직접 통로까지 막는 와이파이 정책에서도 연결되게 한다 (무료/저가 TURN 서비스 검토 후 도입).
// 2) 연결 상태 배지: "연결 중 / 끊김"을 화면에 표시해 학생이 상태를 바로 알게 한다.
// 3) 대규모 방: 한 허브에 30명 이상 몰리는 경우 허브 부하를 여러 개로 나눈다.
// 4) 학급 간 방 분리: 방 아이디에 학급 번호를 넣어 서로 다른 학급이 섞이지 않게 한다.

var RTC_ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

function makeWebRTC(ctx) {
  var myId = ctx.myId;
  var myName = ctx.name || "학생";
  var sendSignal = ctx.sendSignal || function () {};
  var onMsg = ctx.onMsg || function () {};
  var onMembers = ctx.onMembers || function () {};
  var onSnapshot = ctx.onSnapshot || function () {};
  var onStatus = ctx.onStatus || function () {};
  var log = ctx.log || function () {};
  var getState = ctx.getState || function () { return {}; };

  var stopped = true;
  var status = "off";
  var amHost = false;
  var hostIdNow = "";        // 서버 presence가 알려준 지금 허브
  var hostConns = [];        // 허브일 때: [{pc, dc, peerId, name, helloed, lastSeen, cands}]
  var cli = null;            // 허브가 아닐 때: {pc, dc, peerId, cands, madeAt}
  var hubLastSeen = 0;
  var watchdogTimer = null;
  var lastConnectAt = 0;

  function setStatus(s) {
    if (status === s) return;
    status = s;
    try { onStatus(s); } catch (e) {}
  }
  function signal(peerId, msg) {
    try { sendSignal(peerId, msg); } catch (e) {}
  }

  // ---- ICE 후보가 모두 모일 때까지 잠깐 기다린다 (후보가 SDP 안에 다 들어가게). 늦게 온 후보는 별도 메시지로 흘린다 ----
  function waitGather(pc, maxMs) {
    return new Promise(function (resolve) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        try { pc.removeEventListener("icegatheringstatechange", chk); } catch (e) {}
        resolve();
      }
      function chk() { if (pc.iceGatheringState === "complete") finish(); }
      if (pc.iceGatheringState === "complete") { resolve(); return; }
      try { pc.addEventListener("icegatheringstatechange", chk); } catch (e) {}
      setTimeout(finish, maxMs);
    });
  }
  function flushCands(list, pc) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (pc.remoteDescription) { try { pc.addIceCandidate(c); } catch (e) {} }
    }
  }

  // ---- 허브 역할 ----
  function snapshotState() {
    var s = {};
    try { s = getState() || {}; } catch (e) {}
    return { sentences: s.sentences || [], comments: s.comments || [], aiBusy: !!s.aiBusy, aiBusyBy: s.aiBusyBy || "" };
  }
  function findHostConn(peerId) {
    for (var i = 0; i < hostConns.length; i++) { if (hostConns[i].peerId === peerId) return hostConns[i]; }
    return null;
  }
  function dcOpen(entry) { return !!(entry && entry.dc && entry.dc.readyState === "open"); }
  function hubSendTo(entry, payload) {
    try { if (dcOpen(entry)) entry.dc.send(JSON.stringify(payload)); } catch (e) {}
  }
  function hubBroadcast(payload, exclude) {
    for (var i = 0; i < hostConns.length; i++) {
      if (hostConns[i] !== exclude) hubSendTo(hostConns[i], payload);
    }
  }
  function memberNames() {
    var names = [myName];
    for (var i = 0; i < hostConns.length; i++) {
      if (hostConns[i].helloed) names.push(hostConns[i].name);
    }
    return names;
  }
  function pushMembers() {
    var payload = { v: 1, kind: "members", members: memberNames() };
    hubBroadcast(payload);
    try { onMembers(payload.members); } catch (e) {}
  }
  function closeHostConn(entry) {
    try { if (entry.dc) entry.dc.close(); } catch (e) {}
    try { if (entry.pc) entry.pc.close(); } catch (e) {}
  }
  function removeHostConn(entry) {
    var i = hostConns.indexOf(entry);
    if (i >= 0) hostConns.splice(i, 1);
    pushMembers();
  }
  function wireHostChannel(entry) {
    var dc = entry.dc;
    dc.onmessage = function (ev) {
      entry.lastSeen = Date.now();
      var d = safeParse(typeof ev.data === "string" ? ev.data : "");
      if (!d || !d.kind) return;
      if (d.kind === "hello") {
        entry.helloed = true;
        entry.name = (typeof d.name === "string" && d.name.trim()) ? d.name.trim().slice(0, 40) : "학생";
        hubSendTo(entry, { v: 1, kind: "welcome", state: snapshotState() });
        pushMembers();
        log("직접 연결: '" + entry.name + "' 팀원 입장");
      } else if (d.kind === "msg" && d.body) {
        try { onMsg(d.from, d.body); } catch (e) {}
        hubBroadcast(d, entry);
      }
      // ping은 lastSeen 갱신으로 충분하다
    };
    var died = function () {
      if (hostConns.indexOf(entry) >= 0) {
        log("직접 연결: '" + (entry.name || "팀원") + "' 통로 종료");
        removeHostConn(entry);
      }
    };
    dc.onclose = died;
    dc.onerror = died;
  }

  // 허브가 팀원의 연결 제안을 받아 수락한다
  function hostOnOffer(from, msg) {
    if (stopped || hostIdNow !== myId) return; // 내가 허브라는 서버 확인이 온 뒤에만 수락한다 (서로 연결 시도하는 루프 방지)
    var old = findHostConn(from);
    if (old) { closeHostConn(old); removeHostConn(old); }
    var pc = new RTCPeerConnection(RTC_ICE);
    var entry = { pc: pc, dc: null, peerId: from, name: "학생", helloed: false, lastSeen: Date.now(), cands: [] };
    hostConns.push(entry);
    pc.ondatachannel = function (ev) {
      entry.dc = ev.channel;
      wireHostChannel(entry);
    };
    pc.onicecandidate = function (ev) {
      if (ev.candidate) signal(from, { k: "cand", c: ev.candidate });
    };
    pc.setRemoteDescription(msg.sdp)
      .then(function () {
        flushCands(entry.cands, entry.pc);
        entry.cands = [];
        return pc.createAnswer();
      })
      .then(function (ans) { return pc.setLocalDescription(ans); })
      .then(function () { return waitGather(pc, 1200); })
      .then(function () {
        if (stopped || hostIdNow !== myId || findHostConn(entry.peerId) !== entry) return;
        signal(from, { k: "answer", sdp: pc.localDescription });
      })
      .catch(function () { removeHostConn(entry); });
  }

  // ---- 클라이언트 역할 (허브에게 직접 연결) ----
  function destroyClient() {
    if (!cli) return;
    var c = cli;
    cli = null;
    try { if (c.dc) c.dc.close(); } catch (e) {}
    try { if (c.pc) c.pc.close(); } catch (e) {}
    hubLastSeen = 0;
  }
  function connectToHost(peerId) {
    if (stopped || !peerId || peerId === myId) return;
    destroyClient();
    setStatus("connecting");
    var pc = new RTCPeerConnection(RTC_ICE);
    var dc = pc.createDataChannel("jigsaw", { ordered: true });
    var c = { pc: pc, dc: dc, peerId: peerId, cands: [], madeAt: Date.now() };
    cli = c;
    pc.onicecandidate = function (ev) {
      if (ev.candidate) signal(peerId, { k: "cand", c: ev.candidate });
    };
    dc.onopen = function () {
      if (stopped || cli !== c) return;
      hubLastSeen = Date.now();
      setStatus("on");
      try { dc.send(JSON.stringify({ v: 1, kind: "hello", name: myName })); } catch (e) {}
    };
    dc.onmessage = function (ev) {
      hubLastSeen = Date.now();
      var d = safeParse(typeof ev.data === "string" ? ev.data : "");
      if (!d || !d.kind) return;
      if (d.kind === "welcome" && d.state) {
        try { onSnapshot(d.state); } catch (e) {}
        log("직접 연결: 방 상태를 받아 동기화 (늦게 와도 지나온 내용 확인)");
      } else if (d.kind === "members" && d.members) {
        try { onMembers(d.members); } catch (e) {}
      } else if (d.kind === "msg" && d.body) {
        try { onMsg(d.from, d.body); } catch (e) {}
      }
    };
    var died = function () {
      if (cli !== c) return;
      cli = null;
      setStatus("off");
      // 다음 서버 갱신(poll)에서 현재 허브로 다시 이어 붙는다
    };
    dc.onclose = died;
    dc.onerror = died;
    pc.createOffer()
      .then(function (off) { return pc.setLocalDescription(off); })
      .then(function () { return waitGather(pc, 1200); })
      .then(function () {
        if (stopped || cli !== c) return;
        signal(peerId, { k: "offer", sdp: pc.localDescription });
      })
      .catch(function () { if (cli === c) { cli = null; setStatus("off"); } });
    // 제안을 보냈는데 통로가 열리지 않고 오래 지나면 정리한다 (다음 poll에서 다시 시도)
    setTimeout(function () {
      if (stopped || cli !== c) return;
      cli = null;
      setStatus("off");
      try { c.dc.close(); } catch (e) {}
      try { c.pc.close(); } catch (e) {}
    }, 12000);
  }
  function tryConnect(peerId) {
    if (stopped || amHost || !peerId || peerId === myId) return;
    if (cli && cli.peerId === peerId) return;
    if (Date.now() - lastConnectAt < 1500) return;
    lastConnectAt = Date.now();
    connectToHost(peerId);
  }

  // ---- 서버 presence 갱신: 지금 허브가 누구인지 듣고 역할을 정한다 ----
  function setPresence(members, hId) {
    if (stopped) return;
    hostIdNow = hId || "";
    if (hostIdNow === myId) {
      if (!amHost) {
        amHost = true;
        destroyClient();
        setStatus("on");
        pushMembers();
        log("직접 연결: 방 허브 담당 · 팀원 접속 대기");
      }
    } else {
      if (amHost) {
        amHost = false;
        var olds = hostConns.slice();
        hostConns = [];
        for (var i = 0; i < olds.length; i++) closeHostConn(olds[i]);
        log("직접 연결: 허브 역할이 다른 팀원에게 넘어감 · 다시 연결");
      }
      if (hostIdNow) tryConnect(hostIdNow);
    }
  }

  // ---- 연결 협상 메시지 (서버 편지함에서 온 것) ----
  function handleSignal(from, body) {
    if (stopped || !body || !body.msg) return;
    var msg = body.msg;
    if (msg.k === "offer") { hostOnOffer(from, msg); return; }
    if (amHost || hostIdNow === myId) {
      var entry = findHostConn(from);
      if (entry && msg.k === "cand" && msg.c) {
        entry.cands.push(msg.c);
        if (entry.pc.remoteDescription) { flushCands(entry.cands, entry.pc); entry.cands = []; }
      }
      return;
    }
    if (cli && from === cli.peerId) {
      if (msg.k === "answer" && msg.sdp) {
        var c = cli;
        c.pc.setRemoteDescription(msg.sdp)
          .then(function () {
            var list = c.cands; c.cands = [];
            flushCands(list, c.pc);
          })
          .catch(function () {});
      } else if (msg.k === "cand" && msg.c) {
        var c2 = cli;
        c2.cands.push(msg.c);
        if (c2.pc.remoteDescription) { var l2 = c2.cands; c2.cands = []; flushCands(l2, c2.pc); }
      }
    }
  }

  // ---- 생존 확인: 4초마다 핑, 16초 무응답이면 정리한다 ----
  function watchdog() {
    if (stopped) return;
    var now = Date.now();
    if (amHost) {
      hubBroadcast({ v: 1, kind: "ping" });
      for (var i = hostConns.length - 1; i >= 0; i--) {
        var entry = hostConns[i];
        if (!dcOpen(entry) || now - entry.lastSeen > 16000) {
          closeHostConn(entry);
          removeHostConn(entry);
        }
      }
    } else if (cli && cli.dc && cli.dc.readyState === "open") {
      try { cli.dc.send(JSON.stringify({ v: 1, kind: "ping" })); } catch (e) {}
      if (hubLastSeen && now - hubLastSeen > 16000) {
        var c = cli;
        cli = null;
        setStatus("off");
        try { c.dc.close(); } catch (e) {}
        try { c.pc.close(); } catch (e) {}
      }
    }
  }

  return {
    start: function () {
      stopped = false;
      hostIdNow = "";
      amHost = false;
      destroyClient();
      var olds = hostConns.slice();
      hostConns = [];
      for (var i = 0; i < olds.length; i++) closeHostConn(olds[i]);
      setStatus("off");
      if (!watchdogTimer) watchdogTimer = setInterval(watchdog, 4000);
    },
    stop: function () {
      stopped = true;
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
      destroyClient();
      var olds = hostConns.slice();
      hostConns = [];
      for (var i = 0; i < olds.length; i++) closeHostConn(olds[i]);
      setStatus("off");
    },
    setPresence: setPresence,
    handleSignal: handleSignal,
    broadcast: function (body) {
      var payload = { v: 1, kind: "msg", from: myId, body: body };
      if (amHost) { hubBroadcast(payload); return hostConns.length > 0; }
      if (cli && cli.dc && cli.dc.readyState === "open") {
        try { cli.dc.send(JSON.stringify(payload)); return true; } catch (e) { return false; }
      }
      return false;
    },
    status: function () { return status; },
    isHost: function () { return amHost; },
    members: function () { return memberNames(); },
  };
}
// ---------- 팀원 간 직접 연결 (WebRTC + 우리 서버 시그널링) 끝 ----------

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
  // 팀 실시간 연결 상태 (소주제 기반 자동 방 · 팀원 간 직접 연결)
  const [roomConnected, setRoomConnected] = useState(false);
  const [roomMembers, setRoomMembers] = useState([]);
  const [sharedComments, setSharedComments] = useState([]);
  const [roomStatus, setRoomStatus] = useState("");
  const roomIdRef = useRef("");
  const relayIdRef = useRef("");       // 내 아이디 (탭마다 고유)
  const relayActiveRef = useRef(false);
  const relaySeqRef = useRef(0);
  const relayEndpointRef = useRef(""); // 연결 서버(같은 주소의 Netlify 함수) 주소
  const relayTimerRef = useRef(null);  // 편지함 폴링 타이머
  const relayBackoffRef = useRef(400); // 서버 오류 시 재시도 간격
  const sigSeqRef = useRef(0);         // 연결 협상 메시지 발신 번호 (동시 발송 키 충돌 방지)
  const seenMidRef = useRef({});          // 이미 적용한 메시지 식별자 (중복 수신 제거)
  const seenMidListRef = useRef([]);      // 식별자 보존 순서 (오래된 것부터 정리)
  const p2pRef = useRef(null);            // P2P 직접 연결 계층
  const [p2pStatus, setP2pStatus] = useState("off"); // off | connecting | on
  const pendingCommentsRef = useRef([]);  // 보낸 직후 아직 화면 목록에 못 올라간 내 코멘트
  const roomConnectedRef = useRef(false);
  const sentencesRef = useRef([]);
  const sharedCommentsRef = useRef([]);   // 허브가 새 팀원에게 내려줄 코멘트 목록 (최신 값 보관)
  const aiBusyRef = useRef({ on: false, by: "" });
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
    if (roomConnected) {
      // 문장 나누기 결과를 방 전체에 직접 전달한다 (붙여넣은 서사로 시작해도 팀원이 따라온다)
      roomBroadcast({ type: "narrative", text: rawText, sentences: ss, by: nickname || "학생" });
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
    roomBroadcast({ type: "ai-loading", on: !!on, by: nickname || "학생" });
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
      setOpenMap({});
      setDraftMap({});
      if (roomConnected) {
        // 만든 서사를 방 전체에 직접 전달한다 (허브가 모든 팀원에게 즉시 뿌린다)
        roomBroadcast({ type: "narrative", text: out, sentences: ss, by: nickname || "학생" });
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

  // ---------- 팀 실시간 액션 (팀원 간 직접 연결) ----------
  // 서버 편지함에 요청을 넣는다 (연결 성립용 협상 메시지와 멤버 목록 확인에만 쓰인다)
  const relayPost = async function (op, extra) {
    var ep = relayEndpointRef.current;
    if (!ep) return null;
    try {
      var res = await fetch(ep, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ op: op, roomId: roomIdRef.current, id: relayIdRef.current }, extra || {})),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { return null; }
  };

  // 방 전체에 메시지를 뿌린다. 허브를 통해 모든 팀원에게 즉시 전달된다.
  const roomBroadcast = function (body) {
    if (!relayActiveRef.current) return;
    relaySeqRef.current += 1;
    var b = Object.assign({}, body, {
      seq: Date.now() * 1000 + (relaySeqRef.current % 1000),
      mid: relayIdRef.current + "-" + Date.now().toString(36) + "-" + relaySeqRef.current,
    });
    try { if (p2pRef.current) { p2pRef.current.broadcast(b); } } catch (e) {}
  };

  // 직접 연결 시작/중지 (연결 성립까지만 우리 서버 편지함을 쓰고, 내용은 기기 간 직접 통로로)
  const p2pStop = function () {
    if (p2pRef.current) { try { p2pRef.current.stop(); } catch (e) {} }
    p2pRef.current = null;
    if (relayTimerRef.current) { clearTimeout(relayTimerRef.current); relayTimerRef.current = null; }
    setP2pStatus("off");
    roomConnectedRef.current = false;
    setRoomConnected(false);
  };
  // 서버 편지함에 연결 협안 메시지를 넣는다 (받는 팀원 한 명에게만 전달된다)
  const p2pStart = function () {
    if (!roomIdRef.current || !relayIdRef.current) return;
    p2pStop();
    relayActiveRef.current = true;
    relayBackoffRef.current = 400;
    relayEndpointRef.current = roomsEndpoint();
    if (!relayEndpointRef.current) {
      setRoomStatus("배포된 사이트 주소로 접속해 주세요. 연결 서버가 같은 주소에서 자동으로 사용됩니다.");
      return;
    }
    p2pRef.current = makeWebRTC({
      roomId: roomIdRef.current,
      myId: relayIdRef.current,
      name: nickname || "학생",
      sendSignal: function (to, msg) {
        sigSeqRef.current += 1;
        relayPost("send", {
          to: to,
          body: { type: "sig", to: to, msg: msg, seq: Date.now(), n: sigSeqRef.current },
        });
      },
      onMsg: ingest,
      onMembers: function (names) {
        setRoomMembers(names.map(function (n) { return { name: n, topic: expertTopic }; }));
      },
      onSnapshot: applySnapshot,
      onStatus: function (s) {
        setP2pStatus(s);
        var nowOn = s === "on";
        if (nowOn !== roomConnectedRef.current) {
          roomConnectedRef.current = nowOn;
          setRoomConnected(nowOn);
          if (nowOn) {
            setRoomStatus("");
            pushLog("직접 연결됨 · 같은 소주제 팀원과 즉시 동기화");
          } else if (relayActiveRef.current) {
            setRoomStatus("연결이 끊겼습니다. 자동으로 다시 이어 붙는 중...");
          }
        }
      },
      log: pushLog,
      getState: function () {
        return { sentences: sentencesRef.current, comments: sharedCommentsRef.current, aiBusy: aiBusyRef.current.on, aiBusyBy: aiBusyRef.current.by };
      },
    });
    p2pRef.current.start();
    // 서버에 모습을 알린 뒤(멤버 목록), 폴링으로 지금 허브 정보와 연결 협상 메시지를 받아 온다
    relayPost("join", { name: nickname || "학생", topic: expertTopic }).then(function (r) {
      if (!relayActiveRef.current) return;
      if (!r || !r.ok) {
        setRoomStatus("연결 서버에 접근하지 못했습니다. 잠시 후 자동으로 다시 시도합니다.");
        relayTimerRef.current = setTimeout(relayTick, 2000);
        return;
      }
      relayTimerRef.current = setTimeout(relayTick, 150);
    });
  };

  // 서버 편지함 폴링: 연결 성립 중엔 빠르게, 연결된 뒤엔 여유 있게 (내용 전달과 무관한 대기라 부담이 없다)
  const relayTick = async function () {
    relayTimerRef.current = null;
    if (!relayActiveRef.current) return;
    var res = await relayPost("poll", {});
    if (!relayActiveRef.current) return;
    var delay = 1500;
    if (res && res.ok) {
      relayBackoffRef.current = 400;
      if (res.rejoin) {
        await relayPost("join", { name: nickname || "학생", topic: expertTopic });
        delay = 300;
      } else {
        if (p2pRef.current && res.members) {
          try { p2pRef.current.setPresence(res.members, res.hostId); } catch (e) {}
        }
        var msgs = res.msgs || [];
        for (var i = 0; i < msgs.length; i++) {
          var m = msgs[i];
          if (m && m.body && m.body.type === "sig" && p2pRef.current) {
            try { p2pRef.current.handleSignal(m.from, m.body); } catch (e) {}
          }
        }
        var st = p2pRef.current ? p2pRef.current.status() : "off";
        delay = st === "on" ? 2000 : (st === "connecting" ? 600 : 1000);
      }
    } else {
      relayBackoffRef.current = Math.min(relayBackoffRef.current * 2, 8000);
      delay = relayBackoffRef.current;
    }
    if (relayActiveRef.current) {
      relayTimerRef.current = setTimeout(relayTick, delay);
    }
  };

  // 허브가 내려준 방 상태 스냅샷을 적용한다 (늦게 입장해도 지나온 서사·코멘트·잠금을 모두 본다)
  const applySnapshot = function (state) {
    var ss = (state && state.sentences) || [];
    if (ss.length > 0) {
      var key = ss.join("\n");
      if (key !== syncKeyRef.current) {
        syncKeyRef.current = key;
        setSentences(ss.slice());
        setRawText(ss.join(" "));
        setComments({});
        setOpenMap({});
        setDraftMap({});
        pushLog("방의 서사를 받아 문장 " + ss.length + "개 동기화");
      }
    }
    var list = (state && state.comments) || [];
    if (list.length > 0) { applyRoomComments(list); }
    if (state && state.aiBusy) {
      setAiBusy(true);
      setAiBusyBy(state.aiBusyBy || "");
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
    setOpenMap({});
    setDraftMap({});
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

  // 팀원이 보낸 코멘트 하나를 지금 목록에 이어 붙인다 (P2P로 즉시 도착했을 때)
  const applyIncomingComment = function (cmt) {
    if (!cmt || !cmt.id) return;
    setSharedComments(function (cur) {
      for (var i = 0; i < cur.length; i++) { if (cur[i].id === cmt.id) return cur; }
      var out = cur.concat([cmt]);
      out.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      return out;
    });
  };

  // 메시지 하나를 적용한다 (같은 메시지가 두 번 올 수 있어 식별자 mid로 중복을 걸러낸다)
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
    if (body.type === "narrative") {
      if (body.sentences && body.sentences.length > 0) {
        applyNarrative(body.text, body.sentences, body.by || "학생");
      }
    } else if (body.type === "comment" && body.comment) {
      // 팀원의 코멘트를 즉시 화면에 붙인다
      applyIncomingComment(body.comment);
    } else if (body.type === "ai-loading") {
      setAiBusy(!!body.on);
      setAiBusyBy(body.on ? (body.by || "") : "");
    }
  };

  // 새로고침 등으로 다시 들어왔을 때, 이 기기에 저장해 둔 방 기록(서사·코멘트)을 복원한다
  const restoreCache = function (roomId) {
    try {
      var raw = window.localStorage.getItem("jigsawRoom-" + roomId);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data && data.sentences && data.sentences.length > 0 && sentencesRef.current.length === 0) {
        syncKeyRef.current = data.sentences.join("\n");
        setSentences(data.sentences.slice());
        setRawText(data.sentences.join(" "));
        setComments({});
        setOpenMap({});
        setDraftMap({});
        pushLog("이 기기에 저장된 방 서사를 복원함 (" + data.sentences.length + "문장)");
      }
      if (data && data.comments && data.comments.length > 0) {
        applyRoomComments(data.comments);
      }
    } catch (e) {}
  };

  // 학습을 시작하면 선택한 소주제의 방에 자동으로 들어간다 (같은 소주제 팀원끼리 직접 연결)
  const autoRoom = function () {
    var roomId = roomIdForTopic(expertTopic);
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
    restoreCache(roomId);
    setRoomStatus("같은 소주제(" + expertTopic + ") 팀원과 직접 연결하는 중...");
    p2pStart();
  };

  // "다시 연결": 연결을 끊고 방에 처음부터 다시 접속한다 (공유된 방 상태는 유지)
  const reconnectRoom = function () {
    relayActiveRef.current = false;
    p2pStop();
    roomConnectedRef.current = false;
    setRoomConnected(false);
    autoRoom();
  };

  const leaveRoom = function () {
    relayActiveRef.current = false;
    p2pStop();
    relayPost("leave", {});
    syncKeyRef.current = "";
    seenMidRef.current = {};
    seenMidListRef.current = [];
    pendingCommentsRef.current = [];
    roomConnectedRef.current = false;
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

  // 탭을 닫거나 페이지를 떠날 때 서버에 방 나가기를 알린다 (남은 팀원들이 새 허브로 자동 승계)
  useEffect(function () {
    var onUnload = function () {
      try {
        if (relayActiveRef.current && roomIdRef.current && relayIdRef.current && relayEndpointRef.current) {
          navigator.sendBeacon(relayEndpointRef.current, JSON.stringify({ op: "leave", roomId: roomIdRef.current, id: relayIdRef.current }));
        }
      } catch (e) {}
    };
    window.addEventListener("pagehide", onUnload);
    return function () { window.removeEventListener("pagehide", onUnload); };
  }, []);

  // 로컬 서사를 항상 참조로 유지한다 (비동기 흐름에서 최신 값을 쓰기 위해)
  useEffect(function () {
    sentencesRef.current = sentences;
  }, [sentences]);

  // 공유 코멘트와 AI 잠금 상태도 항상 참조로 유지한다 (허브가 스냅샷을 내려줄 때 최신 값을 쓰기 위해)
  useEffect(function () {
    sharedCommentsRef.current = sharedComments;
  }, [sharedComments]);
  useEffect(function () {
    aiBusyRef.current = { on: aiBusy, by: aiBusyBy };
  }, [aiBusy, aiBusyBy]);

  // 방의 서사·코멘트를 이 기기에 저장해 둔다 (새로고침 후 재입장 시 중계 서버 없이 복원)
  useEffect(function () {
    if (!roomIdRef.current) return;
    if (sentences.length === 0 && sharedComments.length === 0) return;
    try {
      window.localStorage.setItem(
        "jigsawRoom-" + roomIdRef.current,
        JSON.stringify({ sentences: sentences, comments: sharedComments, ts: Date.now() })
      );
    } catch (e) {}
  }, [sentences, sharedComments]);
  // 이 문장의 코멘트 대화(내 것 + 팀원 것)를 시간 순으로 모은다. 같은 코멘트가 두 목록에 있으면 아이디로 한 번만 센다.
  const threadFor = function (idx) {
    var seen = {};
    var out = [];
    function push(c) {
      if (!c || !c.id || seen[c.id]) return;
      seen[c.id] = true;
      out.push(c);
    }
    const mine = comments[idx] || [];
    for (var i = 0; i < mine.length; i++) push(mine[i]);
    for (var j = 0; j < sharedComments.length; j++) {
      if (sharedComments[j] && sharedComments[j].idx === idx) push(sharedComments[j]);
    }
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
    if (roomConnected) {
      // 내 화면에는 즉시 올리고, 직접 연결로 팀원 모두에게 즉시 전달한다
      pendingCommentsRef.current = pendingCommentsRef.current.concat([cmt]);
      setSharedComments(function (cur) { return cur.concat([cmt]); });
      roomBroadcast({ type: "comment", comment: cmt });
    }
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
            학습을 시작하면 선택한 소주제의 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 친구들과 자동으로 연결됩니다.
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
                  <p className="text-[11px] text-slate-500 mb-3">학습을 시작하면 "{expertTopic}" 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 팀원들과 서사와 주장·반박 코멘트가 실시간으로 공유됩니다. 방에서 누군가 AI 서사를 생성하면 다른 팀원은 그동안 생성을 할 수 없고, 완료된 서사는 모두에게 즉시 공유됩니다. 연결이 잠시 끊기면 자동으로 다시 이어 붙습니다.</p>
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
                                          <div className="text-slate-700 break-words mt-0.5">{cm.text}</div>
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
                                <div className="flex gap-2">
                                  <input value={draft.text} onChange={function (e) { setDraftMap(function (cur) { const next = Object.assign({}, cur); next[idx] = Object.assign({}, draft, { text: e.target.value }); return next; }); }}
                                    placeholder={draft.side === "주장" ? "이 문장에서 주장할 점을 쓰기" : "다른 주장에 대한 반박을 쓰기"}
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
                  return <div key={i}>· {cm.author || "학생"} ({cm.side}): {cm.text}</div>;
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
      h += "<div>· " + esc(cm.author || "학생") + " [" + esc(cm.side) + "] " + esc(cm.text) + "</div>";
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
