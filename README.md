# 직소 학습지 웹앱 · Netlify 배포 가이드

과학의 역사와 문화 직소(Jigsaw) 수업용 학습지 웹앱입니다.
클라이언트 간 실시간 통신(WebRTC)으로 전문가 그룹 4명이 주장·반박 논의를 함께 합니다.

## 폴더 구조

```
├── index.html            # 앱 진입점 (Tailwind CDN, PeerJS CDN 포함)
├── package.json
├── vite.config.js
├── netlify.toml          # Netlify 빌드 설정
├── src/
│   ├── main.jsx          # React 마운트
│   └── App.jsx           # 학습지 앱 전체 코드 (캔버스와 동일 소스)
└── netlify/
    └── functions/
        └── chat.mjs      # AI 서사 생성용 프록시 함수
```

## 배포 방법

1. 이 파일들을 하나의 폴더(Git 저장소)에 넣고 GitHub 등에 올립니다.
2. Netlify → Add new site → Import an existing project → 저장소 연결.
3. 환경변수 등록: Site configuration → Environment variables →
   - 이름: `MISTRAL_API_KEY`  값: 발급받은 API 키
4. Deploy. 빌드 명령과 배포 폴더는 netlify.toml이 자동으로 처리합니다.
5. 배포 완료 후 학습지 앱에서:
   - AI 서사 생성은 별도 설정 없이 바로 동작합니다. 앱이 Netlify 주소에서
     열리면 `/.netlify/functions/chat` 프록시를 자동으로 사용합니다.
   - 팀 실시간 연결: 방장이 "방 만들기"를 누르면 초대 링크가 생성됩니다.
     링크(또는 QR 코드)를 받은 학생은 클릭만 하면 학습 시작 후 방에 자동 접속됩니다.
     코드 입력이나 설정은 전혀 필요 없습니다.

## 실시간 통신 방식

- PeerJS(WebRTC DataChannel) 기반의 클라이언트 간 직접 통신입니다.
- 연결 성립(시그널링)에만 PeerJS 무료 공용 서버를 이용하고,
  이후 서사·코멘트 데이터는 학생들 기기끼리 직접 주고받습니다.
- 초대 링크는 `https://사이트주소/#room=방코드` 형태입니다. 링크를 열면
  시작 화면에 초대 안내가 뜨고, 학습 시작 버튼을 누르면 방에 자동으로 들어갑니다.
- 방장(방을 만든 학생) 화면이 기준이 되고 방장이 나가면 방이 닫힙니다.
- 학교 네트워크가 UDP/WebRTC를 차단하면 연결이 안 될 수 있습니다.
  그 경우 채팅 서버 중계 방식(Netlify Functions 폴링)으로 바꾸면 됩니다.

## 앱 코드 수정 방법

캔버스(원본)와 `src/App.jsx`는 같은 코드입니다. 캔버스에서 수정한 뒤
그 내용을 `src/App.jsx`에 통째로 붙여넣고 다시 배포하면 됩니다.

## 보안 주의

- API 키는 Netlify 환경변수로만 관리하세요. 클라이언트 코드에는 키가 없습니다.
- `chat.mjs` 프록시가 요청 시 키를 주입하므로, 키가 학생들 브라우저에 노출되지 않습니다.
