# 의뢰인 확인 페이지

주소: `haremakes.com/review/<프로젝트>-<무작위 8자리>/` (지금은 `satiya-j73sfp47`)

| 무엇 | 어디 | 공개 여부 |
|---|---|---|
| 화면 틀과 문구 (한국어·페르시아어) | `src/pages/review/[id].astro` | 공개 저장소. 내용 없음 |
| 페이지 목록과 API 주소 | `src/data/review.json` | 공개 저장소 |
| API | `review-api/worker.js` (Cloudflare Worker) | 코드만 공개. 비밀값 없음 |
| 현황·기록 | Cloudflare D1 | 비공개 |
| 납품 영상 | Cloudflare R2 | 비공개. 비밀번호를 넣은 사람에게만 12시간짜리 주소로 나감 |
| **프로젝트 데이터 파일** | `review-data/<이름>.json` | 내 컴퓨터에만 (git에 안 올라감) |
| 관리 도구 | `scripts/review.py` | Python만 있으면 됨 |

저장소가 공개라서 페이지 주소는 GitHub에서 찾을 수 있습니다. 내용을 지키는 것은 주소가 아니라 비밀번호입니다.

## 평소에 하는 일

모두 `review-data/satiya.json` 한 파일을 고치고 `push` 하면 됩니다.

### 상태 바꾸기 (스토리보드 대기 → 제작 중)
해당 화의 `"stage"`를 `"storyboard"`에서 `"production"`으로 바꾸고:
```powershell
python scripts/review.py push satiya
```

### 영상 납품하기
```powershell
python scripts/review.py video satiya e1 1 "D:\영상\1화_최종.mp4"
```
화 id는 `r1`(기존 1화 재제작), `e1`~`e10`. 그 뒤 숫자는 몇 차 납품인지입니다. 명령이 알려 주는 한 줄을 그 화의 `deliveries`에 넣습니다.
```json
"deliveries": [ { "version": 1, "video": "e1-v1.mp4" } ]
```
```powershell
python scripts/review.py push satiya
```
**push 한 순간이 납품 시각으로 기록되고 검수 3일이 시작됩니다.** 그러니 push 한 직후에 의뢰인에게 알리세요 (계약서 제5조의2 제2항). 마감은 납품일로부터 3일째 되는 날 23:59:59(한국 시간)이고, 그때까지 답이 없으면 페이지가 스스로 '승인'으로 바꿉니다. 마감 하루 전에 한 번 더 알리는 것은 직접 하셔야 합니다 (제5조 제4항).

### 중간 확인 영상 올리기 (납품 아님)
완성 전의 영상을 의뢰인에게 먼저 보여 줄 때 씁니다. 납품으로 기록되지 않아서 검수 3일과 무상 수정 횟수가 시작되지 않고, 의뢰인은 승인·수정 요청 대신 의견만 남깁니다(여러 번 가능, 보낸 글은 고칠 수 없음).
```powershell
python scripts/review.py video satiya e1 p1 "D:\영상\1화_중간.mp4"
```
```json
"previews": [ { "n": 1, "video": "e1-p1.mp4", "note": { "ko": "목소리는 임시입니다.", "fa": "صداها موقتی است." } } ]
```
push 하면 그 화가 '중간 확인'으로 바뀝니다. 의견은 `status`에 나옵니다. 의견을 그만 받으려면 그 항목에 `"closed": true`를 넣고 push 합니다. 그 화에 정식 납품(`deliveries`)을 올리면 중간 확인은 화면에서 내려가고 기록에만 남습니다.

### 자막 붙이기
자막은 영상에 굽지 않고 따로 올립니다. 의뢰인은 재생기의 자막(CC) 단추로 켜고 끄거나 언어를 바꿉니다. srt와 vtt를 받습니다.
```powershell
python scripts/review.py subs satiya e1-p1.ko "D:\자막\ep01.ko.srt"
python scripts/review.py subs satiya e1-p1.fa "D:\자막\ep01.fa.srt"
```
그 영상 항목(`previews`나 `deliveries`)에 `"subs": { "ko": "e1-p1.ko.vtt", "fa": "e1-p1.fa.vtt" }`를 넣고 push 합니다. 자막은 같은 이름으로 다시 올리면 덮어씁니다(오타 수정용). 자막도 로그인한 사람에게만 나갑니다.

### 영상·자막 내려받기 단추
내려받기는 기본으로 닫혀 있습니다. 그 영상 항목(`previews`나 `deliveries`)에 `"download": true`를 넣고 push 하면 영상 아래에 "영상 내려받기" 단추가 생깁니다(올린 mp4 그대로).

두 언어가 함께 든 자막 파일을 내려받게 하려면 이름을 `.srt`로 끝내서 올리고, 그 항목에 `"subsFile"`을 넣습니다. 이 파일은 고치지 않고 그대로 나갑니다.
```powershell
python scripts/review.py subs satiya e1-p2.fa-ko.srt "D:\자막\ep01.fa-ko.srt"
```
```json
{ "n": 2, "video": "e1-p2.mp4", "download": true, "subsFile": "e1-p2.fa-ko.srt" }
```
중간 확인 영상을 새 버전으로 바꿀 때는 덮어쓰지 않고 다음 번호(`p2`)로 올립니다. 화면에는 가장 최근 것만 나옵니다.

### 수정을 시작할 때 (덧붙이기 닫기)
의뢰인은 수정 요청을 보낸 뒤에도 빠뜨린 내용을 덧붙일 수 있습니다. 덧붙인 글은 같은 수정 회차로 치고, 보낸 글은 고치거나 지울 수 없습니다. 수정 작업을 시작할 때 그 납품에 `"revisionStarted": true`를 넣고 push 하면 그 시각이 기록되고 덧붙이기가 닫힙니다. 한 번 닫으면 다시 열 수 없습니다.
```json
"deliveries": [
  { "version": 1, "video": "e1-v1.mp4", "revisionStarted": true }
]
```
표시를 깜빡해도 수정본(다음 차수)을 납품하면 닫힙니다. `status`는 덧붙인 글과, 아직 열려 있는지를 보여 줍니다.

### 수정본 납품하기
의뢰인이 수정 요청을 남기면 그 화는 '수정 중'이 됩니다. 고친 영상은 다음 차수로 올립니다. 납품한 영상은 덮어쓸 수 없습니다.
```powershell
python scripts/review.py video satiya e1 2 "D:\영상\1화_수정.mp4"
```
```json
"deliveries": [
  { "version": 1, "video": "e1-v1.mp4" },
  { "version": 2, "video": "e1-v2.mp4", "note": { "ko": "대사 음량을 올렸습니다.", "fa": "صدای دیالوگ بیشتر شد." } }
]
```
`note`는 선택이고, 그 화의 영상 아래에 나옵니다.

### 배우 목소리 고르기
확인 페이지 맨 아래의 "목소리 선택" 칸에서 의뢰인이 인물마다 목소리 후보를 들어 보고 하나를 고르게 합니다. 화별 승인·수정 횟수와는 관계가 없습니다. 데이터 파일에 `voices`를 넣습니다.
```json
"voices": {
  "closed": false,
  "characters": [
    { "id": "king", "label": { "ko": "왕", "fa": "پادشاه" }, "lang": "ko",
      "candidates": [ { "id": "king_1", "file": "king_1.mp3", "voiceId": "ElevenLabs 후보 ID" } ] }
  ]
}
```
```powershell
python scripts/review.py audio satiya "C:\목소리\candidates"   # 데이터 파일에 적힌 mp3만 올립니다
python scripts/review.py push satiya
python scripts/review.py status satiya                        # 수정 코멘트 아래 "목소리 선택"에 인물, 파일, ElevenLabs 후보 ID, 의견
```
- 음성도 영상처럼 로그인한 사람에게만 서명된 주소로 나갑니다. `voiceId`는 의뢰인 화면으로 보내지 않습니다.
- 의뢰인은 선택을 바꿀 수 있고, 바꿀 때마다 한 줄씩 기록됩니다. 전체 기록은 `export`의 `-목소리.csv`에 있습니다.
- 올린 후보는 덮어쓸 수 없습니다. 후보를 바꾸려면 다른 파일 이름으로 올리세요.
- 선택을 마감하려면 `"closed": true`로 바꾸고 push 합니다.

### 횟수에 넣지 않는 수정 (내 실수로 생긴 오류, 제6조 제4항)
`status`로 그 수정 요청의 번호를 확인하고, 그 화에 `"uncounted": [번호]`를 넣은 뒤 push 합니다.
```powershell
python scripts/review.py status satiya
```

### 제작 기록에 한 줄 남기기
`log`에 추가하고 push 합니다.
```json
{ "date": "2026-12-05", "ko": "2화 스토리보드를 보냈습니다.", "fa": "استوری‌بورد قسمت ۲ ارسال شد." }
```

### 기록 내보내기 (근거 자료)
```powershell
python scripts/review.py export satiya
```
`review-data/export/`에 세 파일이 생깁니다: `-기록.csv`(납품·승인·수정 요청 전체, 한국 시간, 의뢰인이 쓴 글 포함), `-현황.csv`(화별 납품일·마감·승인일·수정 횟수), `.json`(원본). CSV는 엑셀에서 바로 열립니다. 계약 기간에는 가끔 내보내서 따로 보관해 두세요.

기록은 서버 시계로 찍히고, 한 번 남은 줄은 도구로 고치거나 지울 수 없습니다. 승인·수정 요청에는 보낸 기기의 IP 주소와 브라우저 종류도 함께 저장됩니다(내보내기에만 나옴).

### 비밀번호 바꾸기
데이터 파일의 `"password"`를 바꾸고 push. 의뢰인은 새 비밀번호로 다시 들어와야 합니다. 같은 값이면 아무 일도 일어나지 않으니 파일에 그대로 둬도 됩니다.

## 내 컴퓨터에서 먼저 보기

터미널 두 개에서:
```powershell
cd review-api; npm run dev
```
```powershell
npm run dev -- --port 4331
```
그리고 `http://localhost:4331/review/satiya-j73sfp47/`. 모든 명령 끝에 `--local`을 붙이면 시험 서버로 갑니다 (`python scripts/review.py push satiya --local`). 시험 데이터는 `review-api/.wrangler/`에만 생기고, 이 폴더를 지우면 처음으로 돌아갑니다.

## 처음 한 번 (배포)

1. Cloudflare 가입 (무료). R2를 켤 때 카드 등록이 필요합니다. 무료 범위: 영상 10GB 저장, 하루 요청 10만 건. 11편 × 2~3차 납품이면 2~3GB 정도입니다.
2. `review-api` 폴더에서:
   ```powershell
   npx wrangler login
   npx wrangler d1 create hare-review          # 나온 database_id를 wrangler.toml에 넣기
   npx wrangler r2 bucket create hare-review-videos
   npx wrangler secret put SESSION_SECRET      # 무작위 40자 이상. 어디에도 적어 둘 필요 없음
   npx wrangler secret put ADMIN_TOKEN         # 무작위 40자 이상. 이 값은 아래 config.json에도 넣음
   npx wrangler deploy                         # 끝에 나오는 https://hare-review.<계정>.workers.dev 가 API 주소
   ```
   Node가 없으면 Cloudflare 대시보드에서도 됩니다: Worker를 만들어 `worker.js`를 붙여 넣고, Settings → Bindings에서 D1을 `DB`, R2를 `VIDEOS`로 연결하고, Variables에 `ALLOWED_ORIGINS`(`https://haremakes.com,https://www.haremakes.com`)와 두 비밀값을 넣습니다. 표는 첫 요청 때 스스로 만들어집니다.
3. `review-data/config.json`의 `live`에 API 주소와 ADMIN_TOKEN을 넣습니다.
4. `src/data/review.json`의 `"api"`에 API 주소를 넣고 커밋·푸시 (사이트 배포).
5. `review-data/satiya.json`의 `password`, `title`, `client`를 정하고 `python scripts/review.py push satiya`.
6. 휴대폰에서 주소를 열어 두 언어, 비밀번호, 영상 재생을 확인합니다. 의뢰인에게도 계약 전에 한 번 열어 보게 하세요 (특히 이란 안에서 여는 경우).

## 새 프로젝트 추가

1. 무작위 8자리를 만든다: `python -c "import secrets,string; print(''.join(secrets.choice(string.ascii_lowercase+string.digits) for _ in range(8)))"`
2. `src/data/review.json`의 `pages`에 `"<이름>-<8자리>"`를 추가하고 커밋·푸시.
3. `review-data/satiya.json`을 복사해 `review-data/<이름>.json`으로 만들고 `page`, `password`, 화 목록을 고친 뒤 push.

## 끝난 뒤

계약이 끝나면 기록을 내보내 보관하고, 영상은 R2 버킷에서 지웁니다(대시보드 → R2 → hare-review-videos). 페이지를 닫으려면 `src/data/review.json`의 `pages`에서 그 줄을 빼고 푸시합니다.
