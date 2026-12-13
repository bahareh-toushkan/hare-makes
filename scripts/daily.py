"""하루 기록 페이지 관리 도구. Python만 있으면 된다 (추가 설치 없음).

    python scripts/daily.py push taraneh            # 이름과 코드 두 개를 페이지에 반영 (처음 만들 때, 코드를 바꿀 때)
    python scripts/daily.py push taraneh --local    # 내 컴퓨터의 시험 서버(http://localhost:8788)로

설정은 daily-data/config.json, 페이지 데이터는 daily-data/<이름>.json (둘 다 git에 올라가지 않음).
"""
import json
import pathlib
import re
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "daily-data"


def fail(msg):
    sys.exit(f"[멈춤] {msg}")


def read_json(path):
    if not path.exists():
        fail(f"{path} 가 없습니다. daily-api/README.md의 '처음 한 번'을 보고 만드세요.")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        fail(f"{path.name} {e.lineno}번째 줄 근처에 쉼표나 따옴표가 잘못됐습니다: {e.msg}")


def main():
    args = [a for a in sys.argv[1:] if a != "--local"]
    local = "--local" in sys.argv
    if len(args) != 2 or args[0] != "push":
        fail("사용법: python scripts/daily.py push <이름> [--local]")
    cfg = read_json(DATA / "config.json").get("local" if local else "live", {})
    if not cfg.get("api") or not cfg.get("adminToken"):
        fail(f"config.json의 {'local' if local else 'live'}에 api와 adminToken을 채우세요.")
    data = read_json(DATA / f"{args[1]}.json")
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", data.get("page", "")):
        fail('데이터 파일에 "page": "plan-xxxxxxxx" (주소의 마지막 부분)가 있어야 합니다.')
    body = json.dumps({"name": data.get("name"), "kidCode": data.get("kidCode"), "coachCode": data.get("coachCode")}).encode("utf-8")
    req = urllib.request.Request(f"{cfg['api'].rstrip('/')}/admin/space/{data['page']}", data=body, method="PUT")
    req.add_header("Authorization", f"Bearer {cfg['adminToken']}")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "hare-daily-tool")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            out = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read().decode("utf-8"))
        except Exception:
            err = {"error": str(e)}
        if err.get("details"):
            fail("\n  - " + "\n  - ".join(err["details"]))
        fail(f"서버 응답 {e.code}: {err.get('error')}" + (" (adminToken이 맞지 않습니다)" if err.get("error") == "auth" else ""))
    except urllib.error.URLError as e:
        fail(f"{cfg['api']} 에 연결하지 못했습니다 ({e.reason}).")
    print("반영했습니다." + (" 새 페이지를 만들었습니다." if out.get("created") else "")
          + (" 코드가 바뀌어서 두 사람 모두 다시 들어와야 합니다." if out.get("codesChanged") and not out.get("created") else ""))


if __name__ == "__main__":
    main()
