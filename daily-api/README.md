# 하루 기록 페이지

주소: `haremakes.com/daily/<무작위 주소>/` (지금은 `plan-garicjf6`). 페르시아어, 휴대폰 화면 기준.

| 무엇 | 어디 | 공개 여부 |
|---|---|---|
| 화면 틀과 문구 | `src/pages/daily/[id].astro` | 공개 저장소. 내용 없음 |
| 페이지 목록, API 주소, 과목 목록 | `src/data/daily.json` | 공개 저장소 |
| API | `daily-api/worker.js` (Cloudflare Worker `hare-daily`) | 코드만 공개. 비밀값 없음 |
| 기록·플랜·이름 | Cloudflare D1 `hare-daily` | 비공개 |
| 사진 | Cloudflare R2 `hare-daily-photos` | 비공개. 코드를 넣은 사람에게만 12시간짜리 주소로 나감 |
| **이름과 코드 두 개** | `daily-data/<이름>.json` | 내 컴퓨터에만 (git에 안 올라감) |
| 관리 도구 | `scripts/daily.py` | Python만 있으면 됨 |

의뢰인 확인 페이지(`review-api/`)와는 Worker, DB, 버킷, 비밀값이 모두 따로입니다.

저장소가 공개라서 페이지 주소는 GitHub에서 찾을 수 있습니다. 내용을 지키는 것은 주소가 아니라 코드입니다.

## 코드 두 개

- `kidCode`: 기록하는 사람. 기록 추가·삭제, 사진 올리기, 플랜 체크, 다음 날 일정 요청.
- `coachCode`: 플랜 짜는 사람. 플랜 저장, 요청 승인·거절. 기록은 읽기만.
- 둘 다 모든 기록·플랜·리포트를 봅니다. 한 번 넣으면 그 브라우저에서 30일 동안 다시 묻지 않습니다.
- 8자 이상, 서로 달라야 합니다. 15분 안에 8번 틀리면 그 IP는 15분 기다려야 합니다.

## 화면

- **ثبت (기록)**: 단추를 누르면 작은 입력 칸이 열립니다. 시각은 지금으로 채워지고 고칠 수 있습니다. درس·استراحت·سرگرمی·یادگیری جدید·امتحان은 시작과 끝이 있어서, 끝 시각을 비우면 '진행 중'이 되고 «پایان» 단추로 끝냅니다. 새 활동을 시작하거나 «خوابیدم»을 누르면 진행 중이던 활동은 그 시각에 끝납니다. 지난 날(7일 전까지)로 가서 빠진 기록을 넣을 수 있습니다.
- **برنامه (플랜)**: 그날 시간표. 기록하는 사람은 체크, 플랜 짜는 사람은 아래 글 칸에서 고칩니다.
- **گزارش (리포트)**: 그날 요약(공부 시간과 플랜의 공부 시간, 플랜 체크 수, 기상·취침, 밤잠 길이, 쉬는 시간, 취미·새로 배우기), 과목별 공부 시간, 식사, 사진, 그 주(토~금) 표.

날짜는 이란 달력, 시각은 이란 시간(UTC+3:30)으로 나옵니다. 한국에서 열어도 같습니다. 하루는 이란 시간 새벽 4시에 바뀝니다(00:30에 잔 것은 전날 기록).

## 다음 날 중요한 일정 요청 (ترانه → 하래 승인)

- 기록하는 사람은 برنامه 화면 아래 «کار مهم برای فردا»에서 **내일** 꼭 넣고 싶은 일정(제목, 시작·끝 시각, 설명)을 보냅니다. 답을 받기 전에는 지울 수 있습니다.
- 플랜 짜는 사람은 برنامه 화면 맨 위 «درخواست‌های در انتظار تأیید»에서 «تأیید»(승인) 또는 «رد»(거절)을 누릅니다. 기다리는 요청이 있으면 탭 이름에 `برنامه (۲)`처럼 개수가 붙습니다.
- 승인하면 그 날 플랜에 `کار مهم` 칸으로 바로 들어갑니다. 시각이 겹치는 다른 칸은 그대로 두므로 필요하면 글 칸에서 정리합니다. 거절하면 플랜은 그대로입니다.
- 플랜 글에서 직접 쓸 때 종류 낱말은 `مهم`(event)입니다.

## 매일 보고와 자동 플랜 (Claude 예약 작업)

매일 아침(한국 시간) Claude 예약 작업이 이 PC에서 아래 두 명령을 씁니다. PC가 켜져 있고 Claude 데스크톱 앱이 열려 있어야 합니다.

```powershell
python scripts/daily.py report taraneh           # 어제·오늘·내일의 기록, 플랜, 요청을 JSON으로 출력
python scripts/daily.py plan taraneh plan.json   # 플랜 저장
```

- 두 명령은 `daily-data/taraneh.json`의 `coachCode`로 로그인합니다. 코드는 출력하지 않습니다.
- `plan`은 사람이 직접 쓴 칸이 있는 날은 덮어쓰지 않습니다(`--force`를 붙이면 덮어씀). 승인된 요청은 플랜 파일에 없어도 자동으로 넣습니다.
- 플랜 파일 모양: `{"2026-12-17": [{"start": "09:00", "end": "10:30", "kind": "study", "subject": "فیزیک", "note": ""}]}`. kind는 study, break, meal, hobby, learn, exam, sleep, free, event.

## 플랜 쓰는 법

플랜 짜는 사람의 برنامه 화면 글 칸에 한 줄에 한 칸씩 씁니다: `시각 | 종류 | 제목 | 설명` (제목·설명은 없어도 됨).

```
# 2026-12-14
09:00-10:30 | درس | فیزیک | فصل ۳
10:30-10:45 | استراحت
17:00-18:00 | امتحان | انسان و محیط | آنلاین
# 2026-12-15
09:00-10:30 | درس | شیمی
```

- 종류: `درس`(study) `استراحت`(break) `غذا`(meal) `سرگرمی`(hobby) `یادگیری`(learn) `امتحان`(exam) `خواب`(sleep) `آزاد`(free) `مهم`(event). 괄호 안 영어로 써도 됩니다.
- `# 날짜` 줄(서기 YYYY-MM-DD) 아래가 그 날의 플랜입니다. `#` 줄이 없으면 지금 보고 있는 날에 들어갑니다. 여러 날을 한 번에 붙여 넣을 수 있습니다.
- 저장하면 그 날의 플랜이 통째로 바뀝니다. 시각·종류·제목이 그대로인 칸은 체크가 남습니다. `#` 줄만 있고 칸이 없는 날은 플랜이 지워집니다.
- 시각은 이란 시간입니다.

## 과목 바꾸기

`src/data/daily.json`의 `subjects`를 고치고 커밋·푸시합니다.

## 내 컴퓨터에서 먼저 보기

터미널 두 개에서:
```powershell
cd daily-api; npm install; npm run dev
```
```powershell
npm run dev -- --port 4332
```
`daily-data/taraneh.json`에 코드 두 개를 넣고 `python scripts/daily.py push taraneh --local`, 그다음 `http://localhost:4332/daily/plan-garicjf6/`. 시험 데이터는 `daily-api/.wrangler/`에만 생기고, 이 폴더를 지우면(시험 서버를 끈 뒤) 처음으로 돌아갑니다.

## 처음 한 번 (배포)

1. `daily-api` 폴더에서:
   ```powershell
   npm install
   npx wrangler login                          # review-api 때 로그인해 뒀으면 건너뜀
   npx wrangler d1 create hare-daily           # 나온 database_id를 wrangler.toml의 REPLACE_WITH_D1_ID 자리에 넣기
   npx wrangler r2 bucket create hare-daily-photos
   npx wrangler secret put SESSION_SECRET      # 무작위 40자 이상. 어디에도 적어 둘 필요 없음
   npx wrangler secret put ADMIN_TOKEN         # 무작위 40자 이상. 이 값은 아래 config.json에도 넣음
   npx wrangler deploy                         # 끝에 나오는 https://hare-daily.<계정>.workers.dev 가 API 주소
   ```
   무작위 값 만들기: `python -c "import secrets; print(secrets.token_urlsafe(40))"`
2. `daily-data/config.json`의 `live`에 API 주소와 ADMIN_TOKEN을 넣습니다.
3. `daily-data/taraneh.json`의 `kidCode`, `coachCode`를 정하고 `python scripts/daily.py push taraneh`.
4. `src/data/daily.json`의 `"api"`에 API 주소를 넣고 커밋·푸시 (사이트 배포).
5. 휴대폰에서 주소를 열어 두 코드, 기록, 사진, 플랜 저장을 확인합니다. **이란 안에서 열리는지는 직접 열어 봐야 압니다**: 페이지(haremakes.com)와 API(workers.dev) 둘 다 열려야 합니다.

## 코드 바꾸기

`daily-data/taraneh.json`의 코드를 바꾸고 `python scripts/daily.py push taraneh`. 두 사람 모두 새 코드로 다시 들어와야 합니다. 같은 값이면 아무 일도 일어나지 않습니다.

## 새 페이지 추가 (다른 사람용)

1. 무작위 8자리: `python -c "import secrets,string; print(''.join(secrets.choice(string.ascii_lowercase+string.digits) for _ in range(8)))"`
2. `src/data/daily.json`의 `pages`에 `"plan-<8자리>"`를 추가하고 커밋·푸시.
3. `daily-data/taraneh.json`을 복사해 `page`, `name`, 코드를 고친 뒤 push.

## 끝난 뒤

페이지를 닫으려면 `src/data/daily.json`의 `pages`에서 그 줄을 빼고 푸시합니다. 사진은 R2 버킷 `hare-daily-photos`에서, 기록은 D1 `hare-daily`에서 지웁니다(Cloudflare 대시보드).
