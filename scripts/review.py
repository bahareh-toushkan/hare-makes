"""의뢰인 확인 페이지 관리 도구. Python만 있으면 된다 (추가 설치 없음).

    python scripts/review.py video  satiya r1 1 "D:\\영상\\1화_재제작.mp4"   # 영상 올리기 (r1화, 1차 납품)
    python scripts/review.py push   satiya                                   # 데이터 파일을 페이지에 반영
    python scripts/review.py export satiya                                   # 기록을 CSV·JSON으로 내보내기
    python scripts/review.py status satiya                                   # 지금 현황, 수정 코멘트, 목소리 선택 보기
    python scripts/review.py audio  satiya "D:\\목소리\\후보"                    # 목소리 후보 mp3 올리기 (폴더 또는 파일)
    python scripts/review.py video  satiya e1 p1 "D:\\영상\\1화_중간.mp4"        # 중간 확인 영상 올리기 (납품 아님)
    python scripts/review.py subs   satiya e1-p1.ko "D:\\자막\\ep01.ko.srt"      # 자막 올리기 (srt 또는 vtt → e1-p1.ko.vtt)
    python scripts/review.py subs   satiya e1-p1.fa-ko.srt "D:\\자막\\ep01.fa-ko.srt"   # 내려받기용 자막 올리기 (srt 그대로)

맨 뒤에 --local을 붙이면 내 컴퓨터의 시험 서버(http://localhost:8787)로 보낸다.
설정은 review-data/config.json, 프로젝트 데이터는 review-data/<이름>.json (둘 다 git에 올라가지 않음).
"""
import csv
import datetime as dt
import json
import pathlib
import re
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "review-data"
KST = dt.timezone(dt.timedelta(hours=9))
TYPE_KO = {"delivered": "납품", "approved": "승인", "revision_requested": "수정 요청", "revision_added": "수정 요청에 덧붙임", "revision_started": "수정 착수", "preview_posted": "중간 확인 영상 올림", "preview_comment": "중간 확인 의견"}
STATUS_KO = {"preview": "중간 확인", "storyboard": "스토리보드 대기", "production": "제작 중", "review": "확인 대기", "revising": "수정 중", "approved": "승인"}


def fail(msg):
    sys.exit(f"[멈춤] {msg}")


def load_config(local):
    path = DATA / "config.json"
    if not path.exists():
        fail(f"{path} 가 없습니다. review-api/README.md의 '처음 한 번'을 보고 만드세요.")
    cfg = json.loads(path.read_text(encoding="utf-8"))[("local" if local else "live")]
    if not cfg.get("api") or not cfg.get("adminToken"):
        fail(f"config.json의 {'local' if local else 'live'}에 api와 adminToken을 채우세요.")
    return cfg["api"].rstrip("/"), cfg["adminToken"]


def load_project(name):
    path = DATA / f"{name}.json"
    if not path.exists():
        fail(f"{path} 가 없습니다.")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        fail(f"{path.name} {e.lineno}번째 줄 근처에 쉼표나 따옴표가 잘못됐습니다: {e.msg}")
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", data.get("page", "")):
        fail('데이터 파일에 "page": "satiya-xxxxxxxx" (주소의 마지막 부분)가 있어야 합니다.')
    return data


def call(api, token, method, path, body=None, content_type="application/json"):
    req = urllib.request.Request(api + path, data=body, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("User-Agent", "hare-review-tool")
    if body is not None:
        req.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(req, timeout=600) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read().decode("utf-8"))
        except Exception:
            err = {"error": str(e)}
        if err.get("details"):
            fail("\n  - " + "\n  - ".join(err["details"]))
        hint = {"auth": "adminToken이 맞지 않습니다.", "exists": "같은 이름의 영상이 이미 있습니다. 납품한 영상은 덮어쓰지 않습니다. 고친 영상은 다음 차수로 올리세요.",
                "not_found": "그 프로젝트가 아직 없습니다. 먼저 push 하세요."}.get(err.get("error"), "")
        fail(f"서버 응답 {e.code}: {err.get('error')} {hint}")
    except urllib.error.URLError as e:
        fail(f"{api} 에 연결하지 못했습니다 ({e.reason}).")


def kst(iso):
    return dt.datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(KST).strftime("%Y-%m-%d %H:%M:%S")


def cmd_video(api, token, name, episode, version, file):
    data = load_project(name)
    src = pathlib.Path(file)
    if not src.exists():
        fail(f"파일이 없습니다: {src}")
    if src.suffix.lower() != ".mp4":
        fail("mp4 파일만 올릴 수 있습니다.")
    if episode not in [e["id"] for e in data["episodes"]]:
        fail(f"데이터 파일에 화 id '{episode}'가 없습니다.")
    size = src.stat().st_size
    if size > 95 * 1024 * 1024:
        fail(f"파일이 {size / 1048576:.0f}MB입니다. 95MB 이하로 줄여 주세요 (2분 1080p면 보통 60MB 안쪽).")
    preview = version.lower().startswith("p")          # p1, p2: 중간 확인 영상 (납품 아님)
    version = version[1:] if preview else version
    fname = f"{episode}-{'p' if preview else 'v'}{int(version)}.mp4"
    print(f"올리는 중: {src.name} → {fname} ({size / 1048576:.1f}MB)")
    call(api, token, "PUT", f"/admin/video/{data['page']}/{fname}", src.read_bytes(), "video/mp4")
    if preview:
        print(f'올렸습니다. 데이터 파일의 {episode} 화 previews에 다음을 넣고 push 하세요 (납품으로 기록되지 않습니다):\n  {{ "n": {int(version)}, "video": "{fname}" }}')
    else:
        print(f'올렸습니다. 데이터 파일의 {episode} 화 deliveries에 다음을 넣고 push 하세요:\n  {{ "version": {int(version)}, "video": "{fname}" }}')


def cmd_subs(api, token, name, target, file):
    """srt나 vtt 자막을 <target>.vtt로 올린다. 영상에 굽지 않고 재생기에서 켜고 끄는 자막."""
    data = load_project(name)
    src = pathlib.Path(file)
    if not src.exists():
        fail(f"파일이 없습니다: {src}")
    if target.endswith(".srt"):                              # 이름이 .srt로 끝나면 의뢰인이 내려받는 파일로, 고치지 않고 그대로 올린다
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*\.srt", target) or src.suffix.lower() != ".srt":
            fail("내려받기용 자막은 srt 파일을 영문 소문자·숫자·점·줄표 이름으로 (예: e1-p1.fa-ko.srt)")
        text = src.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip()
        call(api, token, "PUT", f"/admin/subs/{data['page']}/{target}", (text + "\n").encode("utf-8"), "application/x-subrip; charset=utf-8")
        print(f'올렸습니다: {target}. 그 영상 항목에 "subsFile": "{target}" 를 넣고 push 하면 자막 내려받기 단추가 생깁니다.')
        return
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", target):
        fail("자막 이름은 영문 소문자·숫자·점·줄표만 (예: e1-p1.ko)")
    text = src.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip()
    if not text.startswith("WEBVTT"):                       # srt → vtt: 머리말을 붙이고 시각의 쉼표를 점으로
        text = "WEBVTT\n\n" + re.sub(r"(\d\d:\d\d:\d\d),(\d{3})", r"\1.\2", text)
    fname = f"{target}.vtt"
    call(api, token, "PUT", f"/admin/subs/{data['page']}/{fname}", (text + "\n").encode("utf-8"), "text/vtt; charset=utf-8")
    lang = target.rsplit(".", 1)[-1]
    print(f'올렸습니다: {fname}. 그 영상 항목에 "subs": {{ "{lang}": "{fname}" }} 를 넣고 push 하세요. 같은 이름으로 다시 올리면 덮어씁니다.')


def cmd_audio(api, token, name, path):
    data = load_project(name)
    src = pathlib.Path(path)
    if not src.exists():
        fail(f"없습니다: {src}")
    wanted = {k["file"] for c in data.get("voices", {}).get("characters", []) for k in c["candidates"]}
    files = sorted(src.glob("*.mp3")) if src.is_dir() else [src]
    if src.is_dir() and wanted:
        files = [f for f in files if f.name in wanted]          # 폴더를 주면 데이터 파일에 적힌 후보만 올린다
        missing = wanted - {f.name for f in files}
        if missing:
            fail("폴더에 없는 후보 파일: " + ", ".join(sorted(missing)))
    if not files:
        fail("올릴 mp3 파일이 없습니다.")
    for f in files:
        req = urllib.request.Request(f"{api}/admin/audio/{data['page']}/{f.name}", data=f.read_bytes(), method="PUT")
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("User-Agent", "hare-review-tool")
        req.add_header("Content-Type", "audio/mpeg")
        try:
            urllib.request.urlopen(req, timeout=600).read()
            print(f"올렸습니다: {f.name} ({f.stat().st_size / 1024:.0f}KB)")
        except urllib.error.HTTPError as e:
            if e.code == 409:
                print(f"이미 있습니다 (그대로 둠): {f.name}")   # 의뢰인이 들은 후보는 덮어쓰지 않는다. 바꾸려면 다른 파일 이름으로
            else:
                fail(f"{f.name}: 서버 응답 {e.code}")
        except urllib.error.URLError as e:
            fail(f"{api} 에 연결하지 못했습니다 ({e.reason}).")
    print("다 올렸으면 push 하세요.")


def voice_rows(res):
    """인물마다 지금의 선택을 한 줄로: (인물, 선택, 파일, ElevenLabs 후보 ID, 의견, 저장 시각, 바꾼 횟수)"""
    rows = []
    for c in (res.get("voices") or {}).get("characters", []):
        ch = c["choice"]
        cand = next((k for k in c["candidates"] if ch and k["id"] == ch["choice"]), None)
        pick = "아직 안 고름" if not ch else "마음에 드는 것이 없음" if ch["choice"] == "none" else ch["choice"]
        rows.append([c["label"]["ko"], pick, cand["file"] if cand else "", (cand or {}).get("voiceId") or "", ch["comment"] if ch else "", kst(ch["at"]) if ch else "", c["changes"]])
    return rows


def print_voices(res):
    rows = voice_rows(res)
    if not rows:
        return
    print("\n── 목소리 선택 (수정 횟수와 무관) ──")
    for label, pick, file, vid, comment, at, changes in rows:
        print(f"{label:<12} {pick}" + (f"  →  {file}  ElevenLabs 후보 ID: {vid}" if file else "") + (f"  ({at} 저장" + (f", {changes}번 바꿈" if changes else "") + ")" if at else ""))
        if comment:
            print(f"    └ 의견: {comment}")
    done = sum(1 for r in rows if r[5])
    print(f"{len(rows)}명 중 {done}명 저장함." + (" 바꾼 기록 전체는 export의 '-목소리.csv'에 있습니다." if done else ""))


def cmd_push(api, token, name):
    data = load_project(name)
    page = data.pop("page")
    password = data.pop("password", None)
    if password == "change-me-before-live" and "localhost" not in api:
        fail("데이터 파일의 password가 아직 시험용 값입니다. 의뢰인에게 줄 비밀번호로 바꾼 뒤 다시 push 하세요.")
    res = call(api, token, "PUT", f"/admin/project/{page}", json.dumps({"data": data, "password": password}, ensure_ascii=False).encode("utf-8"))
    print(f"반영했습니다 ({kst(res['at'])} 한국 시간).")
    for d in res["delivered"]:
        print(f"  새 납품으로 기록: {d['episode']} 화 {d['version']}차 — 지금부터 검수 기간이 시작됩니다. 의뢰인에게 알려 주세요.")
    for d in res.get("previewed", []):
        print(f"  중간 확인 영상으로 기록: {d['episode']} 화 {d['n']} — 납품이 아니므로 검수 기간은 시작되지 않습니다. 의뢰인에게 알려 주세요.")
    for d in res.get("started", []):
        print(f"  수정 착수로 기록: {d['episode']} 화 {d['version']}차 — 지금부터 의뢰인은 이 수정 요청에 덧붙일 수 없습니다.")
    if res["passwordChanged"]:
        print("  비밀번호를 새로 설정했습니다. 의뢰인은 새 비밀번호로 다시 들어와야 합니다.")


def cmd_export(api, token, name):
    data = load_project(name)
    res = call(api, token, "GET", f"/admin/export/{data['page']}")
    labels = {e["id"]: e["label"]["ko"] for e in res["episodes"]}
    stamp = dt.datetime.now(KST).strftime("%Y%m%d-%H%M")
    out = DATA / "export"
    out.mkdir(exist_ok=True)
    (out / f"{name}-{stamp}.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    with open(out / f"{name}-{stamp}-기록.csv", "w", newline="", encoding="utf-8-sig") as f:   # utf-8-sig: 엑셀에서 한글·페르시아어가 깨지지 않게
        w = csv.writer(f)
        w.writerow(["번호", "일시 (한국 시간)", "화", "차수", "구분", "내용", "작성 언어", "IP", "브라우저"])
        for e in res["events"]:
            w.writerow([e["id"], kst(e["at"]), labels.get(e["episode"], e["episode"]), e["version"], TYPE_KO.get(e["type"], e["type"]), e["comment"], e["lang"], e["ip"], e["ua"]])
    with open(out / f"{name}-{stamp}-현황.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["화", "상태", "납품 차수", "최근 납품일 (한국 시간)", "검수 마감 (한국 시간)", "승인일 (한국 시간)", "승인 방식", f"무상 수정 사용 (총 {res['freeRevisions']}회)"])
        for e in res["episodes"]:
            last = e["deliveries"][-1] if e["deliveries"] else None
            w.writerow([e["label"]["ko"], STATUS_KO[e["status"]], len(e["deliveries"]), kst(last["deliveredAt"]) if last else "", kst(last["deadline"]) if last else "",
                        kst(e["approvedAt"]) if e["approvedAt"] else "", ("기간 경과로 승인 간주" if e["deemed"] else "의뢰인 승인") if e["approvedAt"] else "", e["revisionsUsed"]])
    extra = ""
    if res.get("voices"):
        cs = {c["id"]: c for c in res["voices"]["characters"]}
        with open(out / f"{name}-{stamp}-목소리.csv", "w", newline="", encoding="utf-8-sig") as f:
            w = csv.writer(f)
            w.writerow(["인물", "지금의 선택", "파일", "ElevenLabs 후보 ID", "의견", "저장 일시 (한국 시간)", "바꾼 횟수"])
            w.writerows(voice_rows(res))
            w.writerow([])
            w.writerow(["번호", "일시 (한국 시간)", "인물", "선택", "ElevenLabs 후보 ID", "의견", "작성 언어", "IP", "브라우저"])
            for v in res["voiceChoices"]:      # 바꾼 기록 전체
                c = cs.get(v["character"])
                cand = next((k for k in c["candidates"] if k["id"] == v["choice"]), None) if c else None
                w.writerow([v["id"], kst(v["at"]), c["label"]["ko"] if c else v["character"], "마음에 드는 것이 없음" if v["choice"] == "none" else v["choice"],
                            (cand or {}).get("voiceId") or "", v["comment"], v["lang"], v["ip"], v["ua"]])
        extra = f"\n  {name}-{stamp}-목소리.csv (목소리 선택과 바꾼 기록)"
    print(f"내보냈습니다: {out}\n  {name}-{stamp}-기록.csv (승인·수정 요청·납품 전체)\n  {name}-{stamp}-현황.csv (화별 요약){extra}\n  {name}-{stamp}.json (원본)")


def cmd_status(api, token, name):
    data = load_project(name)
    res = call(api, token, "GET", f"/admin/export/{data['page']}")
    for e in res["episodes"]:
        last = e["deliveries"][-1] if e["deliveries"] else None
        extra = f" · 마감 {kst(last['deadline'])}" if e["status"] == "review" else ""
        print(f"{e['label']['ko']:<16} {STATUS_KO[e['status']]}{extra} · 수정 {e['revisionsUsed']}/{e['freeRevisions']}")
        for pv in e.get("previews", []):
            print(f"    · 중간 확인 {pv['n']} ({kst(pv['postedAt'])} 올림, 의견 {len(pv['comments'])}건{'' if pv['open'] else ', 마감'})")
            for c in pv["comments"]:
                print(f"    └ [{c['id']}] ({kst(c['at'])}) {c['comment']}")
        if last and last["response"] and last["response"]["comment"]:
            print(f"    └ [{last['response']['id']}] {last['response']['comment']}")
        for a in (last or {}).get("additions", []):
            print(f"    └ [{a['id']}] (덧붙임 {kst(a['at'])}) {a['comment']}")
        if last and last.get("addOpen"):
            print('    · 의뢰인이 아직 덧붙일 수 있습니다. 수정을 시작할 때 이 납품에 "revisionStarted": true 를 넣고 push 하세요.')
    print_voices(res)


def main():
    args = [a for a in sys.argv[1:] if a != "--local"]
    local = "--local" in sys.argv
    need = {"video": 5, "push": 2, "export": 2, "status": 2, "audio": 3, "subs": 4}
    if not args or args[0] not in need or len(args) != need[args[0]]:
        sys.exit(__doc__)
    api, token = load_config(local)
    {"video": cmd_video, "push": cmd_push, "export": cmd_export, "status": cmd_status, "audio": cmd_audio, "subs": cmd_subs}[args[0]](api, token, *args[1:])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
