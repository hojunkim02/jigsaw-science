// 팀 방 중계 서버 (Netlify Function)
//
// 동작 방식:
// - 학생 기기는 자기 상태(멤버)를 서버에 기록하고 "롱폴링"으로 새 소식을 기다린다.
//   poll 요청에 wait(밀리초)를 붙이면, 서버는 새 메시지·멤버 변동·코멘트가 생길 때까지
//   기다렸다가 그 즉시 응답한다. 때문에 전달 지연이 수백 밀리초 수준(사실상 실시간)이다.
// - 같은 소주제를 선택한 학생은 같은 방(roomId)에 자동으로 모인다.
// - 서버는 "살아있는 멤버 목록", "각자에게 온 편지", "방의 코멘트 기록"을 전달할 뿐,
//   규칙은 클라이언트가 정한다. 방장(첫 입장자)이 방의 서사 상태를 모두에게 뿌린다.
// - 코멘트는 서버가 방 단위로 보관한다: 누가 새로 들어와도/새로고침해도 전체 목록이 내려가고,
//   방장이 누구인지, 방장 기기가 켜져 있는지와 무관하게 항상 전원에게 전달된다.
// - 저장소: Netlify Blobs(배포 환경). 라이브러리를 못 불러오면 메모리(로컬 테스트).
//
// 엔드포인트: https://<내사이트>.netlify.app/.netlify/functions/rooms
//   POST join  { roomId, id, name, topic }   방 입장(또는 재접속). 첫 입장 순서는 유지된다.
//   POST poll  { roomId, id, wait }          심박 + 대기. 새 소식이 생기면 즉시, 아니면 wait 밀리초 후 응답.
//                                            응답: members, msgs(읽은 것은 서버에서 지움), comments, hostId
//   POST send  { roomId, id, to, body }      body를 전달한다. to가 있으면 그 멤버 한 명에게만,
//                                            없으면 살아있는 모든 멤버에게 브로드캐스트 (자기 자신 제외).
//                                            body.type이 "comment"면 방 코멘트 기록에도 영구 보관된다.
//                                            직접 연결(WebRTC)의 연결 협상(offer/answer/교환 후보)은
//                                            to로 지정 전달되며, 실제 학습 내용은 기기 간 직접 통로로 흐른다.
//   POST leave { roomId, id }                방 나가기 (탭 닫기 시 sendBeacon으로도 호출됨)
//   GET                                      서버 자가진단 (저장소 상태와 메시지·코멘트 송수신 점검)
//
// 메시지 저장 방식: 메시지마다 고유 키(i/방/받는사람/시각-보낸사람-번호)를 만들어 저장하고,
// 받는 사람이 읽으면 그 키만 지운다. 동시에 보내도 키가 달라 아무 메시지도 사라지지 않는다.
// 코멘트 기록은 c/방/시각-보낸사람-번호 키로 저장하고 읽어도 지우지 않는다(방의 공유 자료).

const ALIVE_MS = Number(process.env.JIGSAW_ALIVE_MS) || 20000; // 이 시간 동안 poll이 없으면 방에서 나간 것으로 본다
const GC_MS = 10 * 60 * 1000;     // 10분 이상 지난 멤버·편지 기록은 입장 시 정리된다
const COMMENT_GC_MS = 120 * 60 * 1000; // 코멘트 기록은 2시간까지 남긴다 (수업 시간 내내 보존)
const MAX_BODY = 60000;           // 메시지 본문 크기 제한(자)
const WAIT_MAX_MS = 8000;         // 롱폴링 최대 대기 (Netlify 함수 제한 시간 이내로)
const POLL_TICK_MS = 140;         // 대기 중 새 소식을 확인하는 간격 (짧을수록 즉시 전달)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonOut(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: CORS });
}

function sleep(ms) {
  return new Promise(function (res) { setTimeout(res, ms); });
}

// ---------- 저장소: Netlify Blobs, 없으면 메모리(로컬 테스트) ----------

let blobsStore = null;
let blobsTried = false;
let memoryStore = null;

function makeMemoryStore() {
  const data = new Map();
  return {
    get: async function (key, opts) {
      const v = data.get(key);
      if (v === undefined) return null;
      if (opts && opts.type === "json") {
        try { return JSON.parse(v); } catch (e) { return null; }
      }
      return v;
    },
    set: async function (key, value) {
      data.set(key, typeof value === "string" ? value : JSON.stringify(value));
    },
    delete: async function (key) { data.delete(key); },
    list: async function (opts) {
      const prefix = (opts && opts.prefix) || "";
      const out = [];
      data.forEach(function (v, k) { if (k.indexOf(prefix) === 0) out.push({ key: k }); });
      return { blobs: out };
    },
  };
}

async function getStore() {
  if (!blobsTried) {
    blobsTried = true;
    try {
      const mod = await import("@netlify/blobs");
      blobsStore = await mod.getStore("jigsaw-rooms");
    } catch (e) {
      blobsStore = null;
    }
  }
  if (blobsStore) return blobsStore;
  if (!memoryStore) memoryStore = makeMemoryStore();
  return memoryStore;
}

// ---------- 유틸 ----------

function validId(s) {
  return typeof s === "string" && s.length > 0 && s.length <= 100 && /^[A-Za-z0-9_-]+$/.test(s);
}

function padTs(ts) {
  var out = String(ts);
  while (out.length < 15) { out = "0" + out; }
  return out;
}

async function listAlive(store, roomId, now) {
  const res = await store.list({ prefix: "m/" + roomId + "/" });
  const alive = [];
  for (const b of res.blobs) {
    const v = await store.get(b.key, { type: "json" });
    if (v && v.id && typeof v.ts === "number" && now - v.ts <= ALIVE_MS) alive.push(v);
  }
  alive.sort(function (a, b) {
    return (a.joinTs || 0) - (b.joinTs || 0) || (a.id < b.id ? -1 : 1);
  });
  return alive;
}

// 멤버 구성이 바뀌었는지 비교할 서명 (id + 첫 입장 순서)
function presenceSig(members) {
  return members.map(function (m) { return m.id + ":" + (m.joinTs || 0); }).sort().join(",");
}

// 받은 편지를 모두 읽고(읽은 것은 지운다) 돌려준다
async function drainInbox(store, roomId, id) {
  const msgs = [];
  const readKeys = [];
  const ires = await store.list({ prefix: "i/" + roomId + "/" + id + "/" });
  for (const b of ires.blobs) {
    const v = await store.get(b.key, { type: "json" });
    readKeys.push(b.key);
    if (v && v.body && v.from !== id) msgs.push(v);
  }
  msgs.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
  for (const k of readKeys) await store.delete(k);
  return msgs;
}

// 방의 코멘트 기록 전체 (읽어도 지우지 않는다: 새로 들어온 사람도 다 본다)
async function listComments(store, roomId) {
  const out = [];
  const res = await store.list({ prefix: "c/" + roomId + "/" });
  for (const b of res.blobs) {
    const v = await store.get(b.key, { type: "json" });
    if (v && v.cmt) out.push(v);
  }
  out.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
  return out;
}

// ---------- 자가진단 (GET) ----------

async function selfTest() {
  const store = await getStore();
  const out = {
    usingBlobs: blobsStore !== null,
    usingMemoryFallback: blobsStore === null,
    methods: {
      set: typeof store.set,
      get: typeof store.get,
      delete: typeof store.delete,
      list: typeof store.list,
      append: typeof store.append,
    },
  };
  try {
    const now = Date.now();
    const rid = "probe-" + now;
    await store.set("m/" + rid + "/pa", JSON.stringify({ id: "pa", name: "A", topic: "t", joinTs: now, ts: now }));
    await store.set("m/" + rid + "/pb", JSON.stringify({ id: "pb", name: "B", topic: "t", joinTs: now + 1, ts: now }));
    const members = await listAlive(store, rid, now);
    out.membersListed = members.length; // 2가 나와야 정상
    const key = "i/" + rid + "/pb/" + padTs(now) + "-pa-1";
    await store.set(key, JSON.stringify({ from: "pa", ts: now, body: { type: "probe", hello: "world" } }));
    const v = await store.get(key, { type: "json" });
    out.messageReadBack = v && v.body ? v.body.hello : null; // "world"가 나와야 정상
    await store.delete(key);
    // 코멘트 기록 왕복 점검
    const ckey = "c/" + rid + "/" + padTs(now) + "-pa-1";
    await store.set(ckey, JSON.stringify({ cmt: { id: "x1", text: "world" }, ts: now, from: "pa" }));
    const clist = await listComments(store, rid);
    out.commentRoundtrip = clist.length > 0 && clist[0].cmt ? clist[0].cmt.text : null; // "world"
    await store.delete(ckey);
    await store.delete("m/" + rid + "/pa");
    await store.delete("m/" + rid + "/pb");
    // 저장소 조작 속도와 롱폴링 전달 경로 실측 (원격 진단용)
    const t0 = Date.now();
    await store.set("m/" + rid + "/pt", JSON.stringify({ id: "pt", ts: t0 }));
    const t1 = Date.now();
    await store.get("m/" + rid + "/pt", { type: "json" });
    const t2 = Date.now();
    await store.list({ prefix: "m/" + rid + "/" });
    const t3 = Date.now();
    await store.delete("m/" + rid + "/pt");
    const t4 = Date.now();
    out.timings = { setMs: t1 - t0, getMs: t2 - t1, listMs: t3 - t2, deleteMs: t4 - t3 };
    // 롱폴링 전달 실측: 100ms 뒤에 도착하는 메시지를 대기 루프가 몇 ms 만에 잡아내는지
    const mkey2 = "i/" + rid + "/pz/" + padTs(Date.now()) + "-pa-probe";
    let earlyMs = -1;
    let writtenAt = 0;
    const due = Date.now() + 100;
    for (let k = 0; k < 16; k++) {
      if (writtenAt === 0 && Date.now() >= due) {
        await store.set(mkey2, JSON.stringify({ from: "pa", ts: Date.now(), body: { type: "probe", hello: "early" } }));
        writtenAt = Date.now();
      }
      const ires2 = await store.list({ prefix: "i/" + rid + "/pz/" });
      if (ires2.blobs.length > 0 && writtenAt > 0) {
        const v2 = await store.get(mkey2, { type: "json" });
        earlyMs = Date.now() - writtenAt;
        await store.delete(mkey2);
        if (!v2) earlyMs = -1;
        break;
      }
      await sleep(POLL_TICK_MS);
    }
    out.timings.earlyReturnMs = earlyMs;
    out.selfTest = "ok";
  } catch (e) {
    out.selfTest = "error";
    out.error = String((e && e.message) || e);
  }
  return out;
}

// ---------- 핸들러 ----------

export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // GET: 원격에서 서버 상태를 점검할 수 있는 자가진단
  if (req.method === "GET") {
    return jsonOut(await selfTest());
  }
  if (req.method !== "POST") return jsonOut({ ok: false, error: "POST만 지원합니다" }, 405);

  let body = null;
  try {
    body = JSON.parse(await req.text());
  } catch (e) {
    return jsonOut({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
  }
  const op = body && typeof body.op === "string" ? body.op : "";
  const roomId = body ? body.roomId : "";
  const id = body ? body.id : "";
  if (!validId(roomId) || !validId(id)) {
    return jsonOut({ ok: false, error: "방 또는 사용자 아이디가 올바르지 않습니다" }, 400);
  }

  const store = await getStore();
  const now = Date.now();
  const mkey = "m/" + roomId + "/" + id;

  try {
    // --- 입장(재접속 포함) ---
    if (op === "join") {
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 40) : "학생";
      const topic = typeof body.topic === "string" && body.topic.trim() ? body.topic.trim().slice(0, 80) : "";
      // 오래된 멤버 기록과 편지 정리
      const res = await store.list({ prefix: "m/" + roomId + "/" });
      for (const b of res.blobs) {
        const v = await store.get(b.key, { type: "json" });
        if (!v || typeof v.ts !== "number" || now - v.ts > GC_MS) await store.delete(b.key);
      }
      const ires = await store.list({ prefix: "i/" + roomId + "/" });
      for (const b of ires.blobs) {
        // 키 형식: i/방/받는사람/시각-보낸사람-번호
        const parts = b.key.split("/");
        const tail = parts[3] || "";
        const ts = parseInt(tail.split("-")[0], 10) || 0;
        if (now - ts > GC_MS) await store.delete(b.key);
      }
      // 오래된 코멘트 기록 정리
      const cres = await store.list({ prefix: "c/" + roomId + "/" });
      for (const b of cres.blobs) {
        const parts = b.key.split("/");
        const tail = parts[2] || "";
        const ts = parseInt(tail.split("-")[0], 10) || 0;
        if (now - ts > COMMENT_GC_MS) await store.delete(b.key);
      }
      let m = await store.get(mkey, { type: "json" });
      if (m && typeof m.ts === "number" && now - m.ts <= ALIVE_MS) {
        // 재접속: 첫 입장 순서(방장 우선권)는 그대로 유지한다
        m.ts = now;
        m.name = name;
        m.topic = topic;
      } else {
        m = { id: id, name: name, topic: topic, joinTs: now, ts: now };
      }
      await store.set(mkey, JSON.stringify(m));
      return jsonOut({ ok: true, serverNow: now });
    }

    // --- 심박 + 수신 (롱폴링: 새 소식이 생기면 즉시, 아니면 wait 밀리초 후 응답) ---
    if (op === "poll") {
      const pollStart = Date.now();
      const waitMs = typeof body.wait === "number" ? Math.max(0, Math.min(WAIT_MAX_MS, body.wait)) : 0;
      let m = await store.get(mkey, { type: "json" });
      if (!m || typeof m.ts !== "number" || now - m.ts > ALIVE_MS) {
        // 멤버 기록이 만료되었다: 클라이언트가 다시 join 하도록 알린다
        return jsonOut({ ok: true, rejoin: true });
      }
      m.ts = now;
      await store.set(mkey, JSON.stringify(m));
      const deadline = now + waitMs;
      let members = await listAlive(store, roomId, Date.now());
      const sig = presenceSig(members);
      let tickCount = 0;
      for (;;) {
        const msgs = await drainInbox(store, roomId, id);
        if (msgs.length > 0) {
          // 새 편지가 왔다: 지체 없이 즉시 돌려준다
          members = await listAlive(store, roomId, Date.now());
          const comments = await listComments(store, roomId);
          return jsonOut({
            ok: true,
            members: members,
            msgs: msgs,
            comments: comments,
            hostId: members.length > 0 ? members[0].id : null,
            serverNow: Date.now(),
            heldMs: Date.now() - pollStart,
          });
        }
        if (Date.now() >= deadline) {
          const comments = await listComments(store, roomId);
          return jsonOut({
            ok: true,
            members: members,
            msgs: [],
            comments: comments,
            hostId: members.length > 0 ? members[0].id : null,
            serverNow: Date.now(),
            heldMs: Date.now() - pollStart,
          });
        }
        await sleep(POLL_TICK_MS);
        tickCount += 1;
        if (tickCount % 3 === 0) {
          // 멤버 입퇴장 확인은 메시지보다 덜 급하니 세 틱마다
          members = await listAlive(store, roomId, Date.now());
          if (presenceSig(members) !== sig) {
            // 누가 들어오거나 나갔다: 멤버 목록을 즉시 갱신해 준다
            const comments = await listComments(store, roomId);
            return jsonOut({
              ok: true,
              members: members,
              msgs: [],
              comments: comments,
              hostId: members.length > 0 ? members[0].id : null,
              serverNow: Date.now(),
              heldMs: Date.now() - pollStart,
            });
          }
        }
      }
    }

    // --- 전달 (to 지정이면 한 명에게만, 아니면 전원 브로드캐스트) ---
    if (op === "send") {
      const payload = body.body;
      if (!payload || typeof payload.type !== "string") {
        return jsonOut({ ok: false, error: "메시지 형식이 올바르지 않습니다" }, 400);
      }
      if (JSON.stringify(payload).length > MAX_BODY) {
        return jsonOut({ ok: false, error: "메시지가 너무 큽니다" }, 400);
      }
      const members = await listAlive(store, roomId, now);
      const to = typeof body.to === "string" ? body.to : "";
      let n = 0;
      const seqText = typeof payload.seq === "number" ? String(payload.seq) : String(now);
      const sendCount = typeof payload.n === "number" ? payload.n : 0;
      for (const mm of members) {
        if (to ? mm.id !== to : mm.id === id) continue;
        // 키에 발신자·시각·발신 번호를 모두 넣어 같은 밀리초의 동시 발신에도 키가 절대 겹치지 않게 한다
        const key = "i/" + roomId + "/" + mm.id + "/" + padTs(now) + "-" + id + "-" + seqText + "-" + sendCount;
        await store.set(key, JSON.stringify({ from: id, ts: now, body: payload }));
        n += 1;
      }
      // 코멘트는 방 기록에도 영구 보관한다 (방장 중계 없이 전원·후입장자에게 전달)
      if (payload.type === "comment" && payload.comment) {
        const ckey = "c/" + roomId + "/" + padTs(now) + "-" + id + "-" + seqText;
        await store.set(ckey, JSON.stringify({ cmt: payload.comment, ts: now, from: id }));
      }
      return jsonOut({ ok: true, n: n, serverNow: now });
    }

    // --- 퇴장 ---
    if (op === "leave") {
      await store.delete(mkey);
      const ires = await store.list({ prefix: "i/" + roomId + "/" + id + "/" });
      for (const b of ires.blobs) await store.delete(b.key);
      return jsonOut({ ok: true });
    }

    return jsonOut({ ok: false, error: "알 수 없는 명령입니다" }, 400);
  } catch (err) {
    return jsonOut({ ok: false, error: "서버 오류가 발생했습니다" }, 500);
  }
}

export const config = { path: "/.netlify/functions/rooms" };
