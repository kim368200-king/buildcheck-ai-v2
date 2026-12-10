# BuildCheck AI

집 매입 전 검토 앱(매탄동 시연). 지도에서 단지를 고르고 건축물대장 정보와 분석, 체크리스트를 확인합니다.

## 로컬 실행
```
cp .env.example .env   # 키 입력 (저장소에 올리지 않음)
node server.js         # http://localhost:3000
```

## 배포 (Render)
1. GitHub 저장소 `buildcheck-ai`에 이 폴더 내용을 올립니다 (`.env`는 올리지 않습니다).
2. Render → New → Web Service → 저장소 연결.
3. Runtime: Node, Build Command: `npm install`, Start Command: `node server.js`.
4. Environment에 `DATA_GO_KR_KEY`, `KAKAO_REST_KEY`를 입력합니다.
5. Health Check Path: `/api/health`.

무료 플랜은 일정 시간 접속이 없으면 잠들어 첫 접속이 느립니다.

## 주의
- 가상 데이터(매탄동 매탄현대 외 단지, 매물, 호가)는 시연용입니다.
- 매탄현대아파트 수선·공사 이력은 K-APT 연동 전이라 미확인입니다.
- 구조안전진단을 대체하지 않으며 투자 판단을 대신하지 않습니다.
