# BuildCheck AI (매탄동 집 매입 검토)

수원시 영통구 매탄동 27개 단지를 지도와 목록에서 보고, 건축물대장 조회, 등기·임대차·수선 자료 분석, 맞춤 체크리스트와 보고서를 제공합니다.

## 로컬 실행
    cp .env.example .env     # 키 입력
    node server.js           # http://localhost:3000

## 배포 (Render)
1. GitHub 저장소에 이 폴더의 파일을 올립니다 (.env 제외).
2. Render: New > Web Service > 저장소 연결. Build: npm install, Start: node server.js
3. Environment에 DATA_GO_KR_KEY, KAKAO_REST_KEY 입력. Health Check Path: /api/health

## 데이터 구분
- 단지 목록(세대·준공·동수·난방·복도): 공개 집계 사이트 교차 확인
- 실거래: 부동산 집계 사이트 표기 (공식 실거래가 공개시스템 재확인 필요)
- 수선·공사 이력: 미연동 (이력 없음으로 해석하지 않음)
- 매물 호가: 미연동 (표시하지 않음)
- 등기·임대차·수선 자료: 사용자가 올린 PDF 또는 붙여넣은 텍스트에서 규칙으로 추출

구조안전진단을 대체하지 않으며 투자 판단을 대신하지 않습니다.
