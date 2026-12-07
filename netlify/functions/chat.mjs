// AI 서사 생성 프록시 (Netlify Function)
//
// 배포 방법:
// 1. Netlify 사이트 저장소의 netlify/functions/chat.mjs 로 이 파일을 넣습니다.
//    (폴더 구조: netlify/functions/chat.mjs — 파일명이 곧 함수 주소가 됩니다)
// 2. Netlify 사이트 설정 → Environment variables 에 MISTRAL_API_KEY 를 등록합니다.
//    (키를 코드에 넣지 않고 환경변수로만 관리)
// 3. 배포 후 주소: https://<내사이트>.netlify.app/.netlify/functions/chat
// 4. 학습지 앱의 [설정] → "API 주소 (서버 프록시)" 에 위 주소를 붙여넣습니다.
//
// 동작: 학습지가 보낸 요청 본문(model, messages 등)을 그대로 AI API로 전달하고,
// 응답에 CORS 헤더를 붙여 되돌려 줍니다. 학습지 코드는 변경할 필요가 없습니다.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
  const key = process.env.MISTRAL_API_KEY;
  if (!key) {
    return new Response(JSON.stringify({ error: "MISTRAL_API_KEY 환경변수가 설정되지 않았습니다." }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
  try {
    const body = await req.text();
    const upstream = await fetch("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + key,
      },
      body: body,
    });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e && e.message ? e.message : "proxy error" }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
};

export const config = { path: "/.netlify/functions/chat" };
