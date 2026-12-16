"""하루 기록 페이지 관리 도구. Python만 있으면 된다 (추가 설치 없음).

    python scripts/daily.py push taraneh            # 이름과 코드 두 개를 페이지에 반영 (처음 만들 때, 코드를 바꿀 때)
    python scripts/daily.py report taraneh          # 어제·오늘·내일의 기록, 플랜, 요청을 JSON으로 출력 (매일 보고용)
    python scripts/daily.py plan taraneh plan.json  # 플랜 저장. plan.json = {"2026-12-17": [{"start","end","kind","subject","note"}, ...]}
    python scripts/daily.py plan taraneh plan.json --force   # 사람이 직접 쓴 플랜이 있어도 덮어쓰기
    (어느 명령이든 끝에 --local 을 붙이면 내 컴퓨터의 시험 서버 http://localhost:8788 로)

설정은 daily-data/config.json, 페이지 데이터는 daily-data/<이름>.json (둘 다 git에 올라가지 않음).
report와 plan은 그 파일의 coachCode로 로그인한다. 코드는 화면에 출력하지 않는다.
"""
import datetime
import json
import pathlib
import re
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "daily-data"
FLAGS = {"--local", "--force"}


def fail(msg):
    sys.exit(f"[멈춤] {msg}")


def read_json(path):
    if not path.exists():
        fail(f"{path} 가 없습니다. daily-api/README.md의 '처음 한 번'을 보고 만드세요.")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        fail(f"{path.name} {e.lineno}번째 줄 근처에 쉼표나 따옴표가 잘못됐습니다: {e.msg}")


def call(api, method, path, token=None, body=None):
    """API 한 번 호출. 실패하면 이유를 적고 멈춘다."""
    req = urllib.request.Request(f"{api.rstrip('/')}{path}", data=json.dumps(body).encode("utf-8") if body is not None else None, method=method)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "hare-daily-tool")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read().decode("utf-8"))
        except Exception:
            err = {"error": str(e)}
        if err.get("details"):
            fail("\n  - " + "\n  - ".join(err["details"]))
        fail(f"서버 응답 {e.code}: {err.get('error')}" + (" (코드나 adminToken이 맞지 않습니다)" if err.get("error") == "auth" else ""))
    except urllib.error.URLError as e:
        fail(f"{api} 에 연결하지 못했습니다 ({e.reason}).")


def coach_login(api, data):
    out = call(api, "POST", "/login", body={"space": data["page"], "code": data.get("coachCode", "")})
    if out.get("role") != "coach":
        fail("coachCode로 로그인했는데 플랜 짜는 사람 역할이 아닙니다. daily-data의 coachCode를 확인하세요.")
    return out["token"]


def add_days(day, n):
    return (datetime.date.fromisoformat(day) + datetime.timedelta(days=n)).isoformat()


def cmd_push(api, cfg, data, _args, _force):
    if not cfg.get("adminToken"):
        fail("config.json에 adminToken을 채우세요.")
    out = call(api, "PUT", f"/admin/space/{data['page']}", token=cfg["adminToken"],
               body={"name": data.get("name"), "kidCode": data.get("kidCode"), "coachCode": data.get("coachCode")})
    print("반영했습니다." + (" 새 페이지를 만들었습니다." if out.get("created") else "")
          + (" 코드가 바뀌어서 두 사람 모두 다시 들어와야 합니다." if out.get("codesChanged") and not out.get("created") else ""))


def fetch(api, token, page, start, end):
    return call(api, "GET", f"/days?space={page}&from={start}&to={end}", token=token)


def cmd_report(api, _cfg, data, _args, _force):
    token = coach_login(api, data)
    today = fetch(api, token, data["page"], "2000-01-01", "2000-01-01")["today"]      # 이란 시간 기준 오늘 (새벽 4시에 바뀜)
    d = fetch(api, token, data["page"], add_days(today, -2), add_days(today, 1))
    for e in d["entries"]:                                                             # 사진 주소(서명 포함)는 내보내지 않는다
        e["photo"] = bool(e.pop("photoUrl", None))
    out = {"now": d["now"], "today": today, "yesterday": add_days(today, -1), "tomorrow": add_days(today, 1),
           "timezone": "Asia/Tehran (UTC+03:30); entries.at/endAt are UTC, plan and request times are Tehran local; a day starts at 04:00",
           "name": d["name"], "entries": d["entries"], "plans": d["plans"], "requests": d.get("requests", [])}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False, indent=1).encode("utf-8") + b"\n")


def cmd_plan(api, _cfg, data, args, force):
    if len(args) != 1:
        fail("사용법: python scripts/daily.py plan <이름> <플랜.json> [--force]")
    new = read_json(pathlib.Path(args[0]))
    if not isinstance(new, dict) or not new or not all(isinstance(v, list) for v in new.values()):
        fail('플랜 파일은 {"2026-12-17": [ {"start": "09:00", "end": "10:30", "kind": "study", "subject": "...", "note": "..."} ]} 모양이어야 합니다.')
    token = coach_login(api, data)
    days = sorted(new)
    d = fetch(api, token, data["page"], days[0], days[-1])
    approved = [r for r in d.get("requests", []) if r["status"] == "approved"]
    for day in days:
        old = d["plans"].get(day, {}).get("blocks", [])
        # 사람이 직접 쓴 칸(승인된 요청에서 온 칸이 아닌 것)이 하나라도 있으면 덮어쓰지 않는다
        if not force and any(not b.get("req") for b in old):
            fail(f"{day} 에는 이미 플랜이 있어서 덮어쓰지 않았습니다. 그래도 바꾸려면 --force 를 붙이세요.")
        # 승인된 요청은 빠뜨리지 않는다: 새 플랜에 없으면 넣는다
        have = {b.get("req") for b in new[day]}
        for r in approved:
            if r["day"] == day and r["id"] not in have:
                new[day].append({"start": r["start"], "end": r["end"], "kind": "event", "subject": r["title"], "note": r["note"], "req": r["id"]})
        new[day].sort(key=lambda b: (int(b["start"][:2]) * 60 + int(b["start"][3:]) - 240) % 1440)
    call(api, "PUT", "/plans", token=token, body={"space": data["page"], "plans": new})
    print("플랜을 저장했습니다: " + ", ".join(f"{day} ({len(new[day])}칸)" for day in days))


def main():
    args = [a for a in sys.argv[1:] if a not in FLAGS]
    local, force = "--local" in sys.argv, "--force" in sys.argv
    cmds = {"push": cmd_push, "report": cmd_report, "plan": cmd_plan}
    if len(args) < 2 or args[0] not in cmds:
        fail("사용법: python scripts/daily.py push|report|plan <이름> [플랜.json] [--force] [--local]")
    cfg = read_json(DATA / "config.json").get("local" if local else "live", {})
    if not cfg.get("api"):
        fail(f"config.json의 {'local' if local else 'live'}에 api를 채우세요.")
    data = read_json(DATA / f"{args[1]}.json")
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", data.get("page", "")):
        fail('데이터 파일에 "page": "plan-xxxxxxxx" (주소의 마지막 부분)가 있어야 합니다.')
    cmds[args[0]](cfg["api"], cfg, data, args[2:], force)


if __name__ == "__main__":
    main()
