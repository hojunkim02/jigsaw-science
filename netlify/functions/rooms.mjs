// 팀 방 중계 서버 (Netlify Function)
//
// 동작 방식:
// - 학생 기기는 자기 상태(멤버)를 서버에 기록하고 2~3초 간격으로 poll 한다 (심박 겸 메시지 수신).
// - 같은 소주제를 선택한 학생은 같은 방(roomId)에 자동으로 모인다.
// - 서버는 "살아있는 멤버 목록"과 "각자에게 온 편지"를 전달할 뿐, 게임 규칙은 클라이언트가 정한다.
// - 방장(첫 입장자, joinTs가 가장 빠른 사람)이 방 상태를 모두에게 브로드캐스트한다.
// - 저장소: Netlify Blobs(배포 환경). 라이브러리가 없으면 메모리(로컬 테스트).
//
// 엔드포인트: https://<내사이트>.netlify.app/.netlify/functions/rooms
// 모든 요청/응답은 JSON POST.
//
// 요청 목록:
//   join  { roomId, id, name, topic }            방 입장(또는 재접속). 첫 입장 순서는 유지된다.
//   poll  { roomId, id }                         심박 + 멤버 목록 + 받은 메시지 수신
//   send  { roomId, id, body }                   방의 모든 살아있는 멤버에게 body 브로드캐스트 (자기 자신 제외)
//   leave { roomId, id }                         방 나가기 (탭 닫기 시 sendBeacon으로도 호출됨)
//
// 과금 안내: Netlify 새 무료 요금제(크레딧 방식)에서 함수는 연산 시간(GB-시간) 기준이므로,
// 이 서버는 요청 하나를 최대한 빨리 끝내도록 설계했다 (폴링 1회 = 몇 백 밀리초 미만).

const ALIVE_MS = 12000;          // 이 시간 동안 poll이 없으면 방에서 나간 것으로 본다
const GC_MS = 10 * 60 * 1000;    // 10분 이상 심박이 없는 멤버 기록은 입장 시 정리된다
const BUCKET_MS = 20000;         // 받은편지함 버킷 단위 (읽은 편지는 2버킷 뒤에 지운다)
const MAX_BODY = 60000;          // 메시지 본문 크기 제한(자)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonOut(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: CORS });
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
    append: async function (key, value) {
      let list = [];
      const cur = data.get(key);
      if (cur !== undefined) { try { list = JSON.parse(cur); } catch (e) { list = []; } }
      list.push(typeof value === "string" ? value : JSON.stringify(value));
      data.set(key, JSON.stringify(list));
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

// ---------- 핸들러 ----------

export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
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
      // 오래된 멤버 기록 정리
      const res = await store.list({ prefix: "m/" + roomId + "/" });
      for (const b of res.blobs) {
        const v = await store.get(b.key, { type: "json" });
        if (!v || typeof v.ts !== "number" || now - v.ts > GC_MS) await store.delete(b.key);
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

    // --- 심박 + 수신 ---
    if (op === "poll") {
      let m = await store.get(mkey, { type: "json" });
      if (!m || typeof m.ts !== "number" || now - m.ts > ALIVE_MS) {
        // 멤버 기록이 만료되었다: 클라이언트가 다시 join 하도록 알린다
        return jsonOut({ ok: true, rejoin: true });
      }
      m.ts = now;
      await store.set(mkey, JSON.stringify(m));
      const members = await listAlive(store, roomId, now);
      const cur = Math.floor(now / BUCKET_MS);
      const msgs = [];
      const buckets = [0, 1];
      for (const off of buckets) {
        const v = await store.get("i/" + roomId + "/" + id + "/" + (cur - off), { type: "json" });
        if (Array.isArray(v)) {
          for (const s of v) {
            let mm = s;
            if (typeof s === "string") { try { mm = JSON.parse(s); } catch (e) { mm = null; } }
            if (mm && mm.from !== id) msgs.push(mm);
          }
        }
      }
      msgs.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      // 읽은 편지함 정리 (자기 박스만 지우므로 다른 사람과 충돌 없음)
      await store.delete("i/" + roomId + "/" + id + "/" + (cur - 2));
      await store.delete("i/" + roomId + "/" + id + "/" + (cur - 3));
      return jsonOut({
        ok: true,
        members: members,
        msgs: msgs,
        hostId: members.length > 0 ? members[0].id : null,
        serverNow: now,
      });
    }

    // --- 브로드캐스트 ---
    if (op === "send") {
      const payload = body.body;
      if (!payload || typeof payload.type !== "string") {
        return jsonOut({ ok: false, error: "메시지 형식이 올바르지 않습니다" }, 400);
      }
      if (JSON.stringify(payload).length > MAX_BODY) {
        return jsonOut({ ok: false, error: "메시지가 너무 큽니다" }, 400);
      }
      const members = await listAlive(store, roomId, now);
      const bucket = Math.floor(now / BUCKET_MS);
      let n = 0;
      for (const mm of members) {
        if (mm.id === id) continue;
        await store.append(
          "i/" + roomId + "/" + mm.id + "/" + bucket,
          JSON.stringify({ from: id, ts: now, body: payload })
        );
        n += 1;
      }
      return jsonOut({ ok: true, n: n, serverNow: now });
    }

    // --- 퇴장 ---
    if (op === "leave") {
      await store.delete(mkey);
      const bucket = Math.floor(now / BUCKET_MS);
      await store.delete("i/" + roomId + "/" + id + "/" + bucket);
      await store.delete("i/" + roomId + "/" + id + "/" + (bucket - 1));
      return jsonOut({ ok: true });
    }

    return jsonOut({ ok: false, error: "알 수 없는 명령입니다" }, 400);
  } catch (err) {
    return jsonOut({ ok: false, error: "서버 오류가 발생했습니다" }, 500);
  }
}

export const config = { path: "/.netlify/functions/rooms" };
