# rrweb 사용자 행동 분석 시스템 구축 가이드

## 전체 구조

```
[사용자 브라우저]
    rrweb 녹화 (rrweb-tracker.js)
    마스킹 → 이벤트 버퍼링 → 배치 전송
         │
         │ sendBeacon / fetch (keepalive)
         ▼
[서버: Node.js + Express]  ← server.js
    요청 수신 → gzip 압축 → SQLite 저장
         │
         ▼
[DB: sessions.db (SQLite)]
    sessions 테이블 + event_batches 테이블
```

---

## STEP 1: 프론트엔드 설치

### HTML에 삽입 (서비스 페이지의 </body> 바로 위)

```html
<!-- 1) rrweb 라이브러리 로드 -->
<script src="https://cdn.jsdelivr.net/npm/rrweb@latest/dist/rrweb.min.js"></script>

<!-- 2) 트래커 로드 -->
<script src="/static/rrweb-tracker.js"></script>
```

### 마스킹 설정 수정 (rrweb-tracker.js 상단 CONFIG)

```js
maskSelectors: [
  '.patient-info',      // 추가할 CSS 선택자
  '[data-sensitive]',   // data 속성 방식 추천
],
blockSelectors: [
  '#xray-viewer',       // 완전히 차단할 요소
],
```

**팁**: 개발자에게 민감 데이터 HTML 요소에 `data-sensitive="true"` 속성을 붙여달라고 요청하면 가장 안전합니다.

---

## STEP 2: 서버 설치 및 실행

### 필요 사항
- Node.js 18 이상 ([nodejs.org](https://nodejs.org) 다운로드)

### 설치

```bash
# 파일 3개를 같은 폴더에 놓고:
npm install

# 서버 시작
node server.js
```

### 환경 변수 설정 (선택)

```bash
PORT=3000                              # 포트 (기본: 3000)
DB_PATH=/data/sessions.db             # DB 파일 경로
ALLOWED_ORIGIN=https://your-app.com   # CORS 허용 도메인
```

---

## STEP 3: 성능 최적화 원리 요약

| 기법 | 적용 위치 | 효과 |
|------|-----------|------|
| **이벤트 버퍼링** | 프론트엔드 | 매 이벤트마다 전송 안 함, 5초 배치 |
| **requestIdleCallback** | 프론트엔드 | 브라우저 유휴 시간에만 전송 |
| **sendBeacon** | 프론트엔드 | 메인 스레드 비차단, 이탈 시 보장 |
| **mousemove 샘플링** | rrweb 설정 | 50ms 간격으로 줄여 이벤트 수 감소 |
| **inlineImages: false** | rrweb 설정 | CAD 이미지 데이터 전송 차단 |
| **gzip 압축** | 서버 | 저장 용량 60-80% 절감 |
| **SQLite 트랜잭션** | 서버 | 배치 단위 원자 저장, IO 최소화 |
| **Prepared Statements** | 서버 | SQL 파싱 재사용, DB 처리 속도↑ |

---

## STEP 4: 세션 재생 (이탈 분석)

저장된 세션을 재생하려면 rrweb-player를 사용합니다.

```html
<!-- 재생 페이지 예시 -->
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/rrweb-player@latest/dist/style.css" />
<script src="https://cdn.jsdelivr.net/npm/rrweb-player@latest/dist/index.js"></script>

<div id="player"></div>
<script>
  // 서버에서 세션 이벤트 가져오기
  fetch('/api/sessions/sess_1234567_abcdefg')
    .then(r => r.json())
    .then(({ events }) => {
      new rrwebPlayer({
        target: document.getElementById('player'),
        props: { events, width: 1280, height: 720 }
      });
    });
</script>
```

---

## 용량 예측

| 사용자 | 평균 세션 | 일일 저장량 (압축 후) |
|--------|-----------|----------------------|
| 100명/일 | 10분 | ~50MB |
| 500명/일 | 10분 | ~250MB |
| 1000명/일 | 10분 | ~500MB |

SQLite는 수십 GB까지 문제없이 처리합니다.  
월 1~2GB 수준이면 서버 디스크 용량만 충분하면 됩니다.

---

## 보안 체크리스트

- [ ] `maskSelectors`에 모든 환자 개인정보 선택자 포함 확인
- [ ] `blockSelectors`에 X-ray, 스캔 뷰어 포함 확인
- [ ] 서버는 내부망 또는 VPN 뒤에 배치
- [ ] HTTPS 적용 (Let's Encrypt 무료)
- [ ] `ALLOWED_ORIGIN`을 와일드카드(*) 대신 특정 도메인으로 설정
- [ ] DB 파일 정기 백업 설정
- [ ] 개인정보처리방침에 세션 녹화 고지 추가 (법적 요건)
