"""Static + unit tests for the Silicon Labs firmware data (sl/) and
.github/scripts/process_sl.py. No network: the SL pipeline is not run."""
import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import warnings

import pytest

ROOT = Path(__file__).resolve().parents[2]
SL = ROOT / "sl"
SCRIPT = ROOT / ".github" / "scripts" / "process_sl.py"
OWN_RAW = "https://raw.githubusercontent.com/xyzroe/XZG-MT/fw_files/"
FW_TYPES = {"zigbee_ncp", "zb_router", "multipan", "openthread_rcp"}

# Files kept in the repo from earlier runs that the current manifest no longer
# lists (upstream dropped them). This list may only shrink.
KNOWN_UNLISTED = {
    "sl/openthread_rcp/Sonoff Dongle-LMG21/donglelmg21_mg21_openthread_stable_2.4.4_460800.gbl",
    "sl/openthread_rcp/Sonoff ZBDongle-E/donglee_mg21_openthread_stable_2.4.4_460800.gbl",
    "sl/zb_router/Sonoff Dongle-LMG21/donglelmg21_mg21_zigbeerouter_stable_7.5.0_115200.gbl",
    "sl/zb_router/Sonoff ZBDongle-E/donglee_mg21_zigbeerouter_stable_6.10.3_115200.gbl",
    "sl/zb_router/Sonoff ZBDongle-E/donglee_mg21_zigbeerouter_stable_7.4.3_115200.gbl",
    "sl/zb_router/Sonoff ZBDongle-E/donglee_mg21_zigbeerouter_stable_8.0.2_115200.gbl",
    "sl/zigbee_ncp/Sonoff Dongle-LMG21/donglelmg21_mg21_zigbee_stable_7.4.5_115200.gbl",
    "sl/zigbee_ncp/Sonoff Dongle-LMG21/donglelmg21_mg21_zigbee_stable_7.5.0_115200.gbl",
    "sl/zigbee_ncp/Sonoff Dongle-LMG21/donglelmg21_mg21_zigbee_stable_8.0.2_115200.gbl",
    "sl/zigbee_ncp/Sonoff ZBDongle-E/donglee_mg21_zigbee_stable_6.10.3_115200.gbl",
    "sl/zigbee_ncp/Sonoff ZBDongle-E/donglee_mg21_zigbee_stable_7.4.1_115200.gbl",
    "sl/zigbee_ncp/Sonoff ZBDongle-E/donglee_mg21_zigbee_stable_7.4.3_115200.gbl",
    "sl/zigbee_ncp/Sonoff ZBDongle-E/donglee_mg21_zigbee_stable_7.4.4_115200.gbl",
    "sl/zigbee_ncp/Sonoff ZBDongle-E/donglee_mg21_zigbee_stable_8.0.2_115200.gbl",
}


@pytest.fixture(scope="module")
def sl():
    spec = importlib.util.spec_from_file_location("process_sl", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def tasks():
    return json.loads((SL / "task.json").read_text())


@pytest.fixture(scope="module")
def manifest():
    return json.loads((SL / "manifest.json").read_text())


def entries(manifest):
    for fw_type, chips in manifest.items():
        for chip, boards in chips.items():
            for board, files in boards.items():
                for name, e in files.items():
                    yield fw_type, chip, board, name, e


def repo_files():
    return {p.relative_to(ROOT).as_posix() for p in SL.rglob("*")
            if p.is_file() and p.name not in ("task.json", "manifest.json")}


# ---------------------------------------------------------------- task.json
def test_task_json_structure(tasks):
    # Chip -> Board -> list of configs; a config is either a folder source
    # (optional base "folder"/"signed" + per-type {folder?, signed?, mask?})
    # or a JSON source ("json" + "dongleType" + per-type {firmwareType}).
    assert isinstance(tasks, dict) and tasks
    sources = []
    for chip, boards in tasks.items():
        assert isinstance(boards, dict) and boards, chip
        for board, configs in boards.items():
            assert isinstance(configs, list) and configs, board
            for cfg in configs:
                assert isinstance(cfg, dict), board
                if "signed" in cfg:
                    assert isinstance(cfg["signed"], bool), board
                if "json" in cfg:
                    assert cfg["json"].startswith("https://"), board
                    assert cfg.get("dongleType"), board
                    types = {k: v for k, v in cfg.items() if k not in ("json", "dongleType", "signed")}
                    assert types, board
                    for fw_type, v in types.items():
                        assert fw_type in FW_TYPES, (board, fw_type)
                        assert v.get("firmwareType"), (board, fw_type)
                    sources.append((chip, board, cfg["json"], cfg["dongleType"]))
                else:
                    types = {k: v for k, v in cfg.items() if k not in ("folder", "signed")}
                    assert types, board
                    for fw_type, v in types.items():
                        assert fw_type in FW_TYPES, (board, fw_type)
                        assert isinstance(v, dict), (board, fw_type)
                        folder = v.get("folder", cfg.get("folder"))
                        assert folder and folder.startswith("https://github.com/"), (board, fw_type)
                        assert "/tree/" in folder, (board, fw_type, folder)
                        sources.append((chip, board, fw_type, folder, v.get("mask")))
    dups = sorted({x for x in sources if sources.count(x) > 1})
    assert not dups, dups


# ---------------------------------------------------------------- manifest
def test_manifest_structure(manifest):
    assert set(manifest) <= FW_TYPES
    for fw_type, chip, board, name, e in entries(manifest):
        assert e.get("link", "").startswith("https://"), (board, name)
        assert e.get("ver"), (board, name)
        assert e.get("baud") in ("115200", "230400", "460800", "921600"), (board, name, e.get("baud"))


def test_own_links_exist_in_repo(manifest):
    missing = []
    for fw_type, chip, board, name, e in entries(manifest):
        if e["link"].startswith(OWN_RAW):
            rel = e["link"][len(OWN_RAW):]
            if not (ROOT / rel).is_file():
                missing.append(rel)
            if not rel.startswith(f"sl/{fw_type}/") or not rel.endswith("/" + name):
                missing.append(f"wrong place: {rel}")
    assert not missing, missing


def test_every_repo_file_in_manifest(manifest):
    listed = {e["link"][len(OWN_RAW):] for *_, e in entries(manifest) if e["link"].startswith(OWN_RAW)}
    unlisted = repo_files() - listed
    assert unlisted <= KNOWN_UNLISTED, sorted(unlisted - KNOWN_UNLISTED)


def test_repo_files_layout():
    for rel in repo_files():
        parts = rel.split("/")
        assert len(parts) == 4 and parts[1] in FW_TYPES, rel


# ---------------------------------------------------------------- no deletions vs base
def _git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)


@pytest.fixture(scope="module")
def base_ref():
    ref = os.environ.get("BASE_REF") or "origin/fw_files"
    if _git("rev-parse", "--verify", "--quiet", ref + "^{commit}").returncode != 0:
        msg = (f"base ref {ref} not available: preservation tests NOT run "
               f"(git fetch origin fw_files, or set BASE_REF)")
        if os.environ.get("GITHUB_ACTIONS") == "true":
            pytest.fail(msg + " - required in CI")
        warnings.warn(msg)
        print(f"WARNING: {msg}", file=sys.stderr)
        pytest.skip(msg)
    return ref


def test_no_sl_file_deleted_or_renamed(base_ref):
    r = _git("diff", "--name-status", "-M", base_ref, "--", "sl/")
    assert r.returncode == 0, r.stderr
    bad = [l for l in r.stdout.splitlines() if l[:1] in ("D", "R")]
    assert not bad, bad


# ---------------------------------------------------------------- unit tests
@pytest.mark.parametrize("name,ver", [
    ("ncp-uart-sw_6.7.10_115200.ota", "6.7.10"),
    ("ncp-uart-sw-7.4.5.0_115200.ota", "7.4.5.0"),
    ("donglee_mg21_zigbee_stable_9.0.2_115200.gbl", "9.0.2"),
    ("donglem_mg24_zigbeerouter_stable_1.0.0_115200_7.5.0.gbl", "1.0.0"),
    ("firmware.gbl", "0.0.0"),
])
def test_extract_version(sl, name, ver):
    assert sl.extract_version(name) == ver


@pytest.mark.parametrize("name,baud", [
    ("x_6.7.10_115200.ota", "115200"),
    ("x_2.4.4_460800.gbl", "460800"),
    ("x_230400.gbl", "230400"),
    ("x_1.0.0.gbl", "115200"),
])
def test_extract_baud(sl, name, baud):
    assert sl.extract_baud(name) == baud


def test_get_github_api_url(sl):
    assert sl.get_github_api_url(
        "https://github.com/xsp1989/zigbeeFirmware/tree/master/firmware/Zigbee3.0_Dongle-NoSigned/EZSP"
    ) == "https://api.github.com/repos/xsp1989/zigbeeFirmware/contents/firmware/Zigbee3.0_Dongle-NoSigned/EZSP?ref=master"
    assert sl.get_github_api_url("https://github.com/o/r/tree/main") == \
        "https://api.github.com/repos/o/r/contents/?ref=main"
    assert sl.get_github_api_url("https://example.com/file.gbl") is None


@pytest.mark.parametrize("raw,clean", [
    ("Sonoff ZBDongle-E", "Sonoff ZBDongle-E"),
    ("SM-011 V1.0/ZYZBP008", "SM-011 V1.0_ZYZBP008"),
    ('a<b>c:d"e\\f|g?h*i', "a_b_c_d_e_f_g_h_i"),
    ("  padded  ", "padded"),
])
def test_sanitize_folder_name(sl, raw, clean):
    assert sl.sanitize_folder_name(raw) == clean


def test_get_local_raw_url(sl):
    assert sl.get_local_raw_url("sl/zigbee_ncp/B/f.gbl") == OWN_RAW + "sl/zigbee_ncp/B/f.gbl"


# ------------------------------------------------- board/type parity (#130 regression)
def configured_pairs(tasks):
    """(chip, board, fw_type) for every firmware type task.json asks for."""
    pairs = set()
    for chip, boards in tasks.items():
        for board, configs in boards.items():
            for cfg in configs:
                for k, v in cfg.items():
                    if k in FW_TYPES and isinstance(v, dict):
                        pairs.add((chip, board, k))
    return pairs


def test_every_configured_board_and_type_in_manifest(tasks, manifest):
    # The 2026-12-28 run hit the GitHub API rate limit and silently dropped
    # SM-011 V1.0/ZYZBP008, ZB-GW04 v1.1/v1.2 and the darkxst ZBDongle-E files.
    missing = sorted(p for p in configured_pairs(tasks)
                     if not manifest.get(p[2], {}).get(p[0], {}).get(p[1]))
    assert not missing, f"boards/types without firmware: {missing}"


def test_no_board_type_lost_vs_base(base_ref, manifest):
    old = json.loads(_git("show", f"{base_ref}:sl/manifest.json").stdout)
    lost = []
    for fw_type, chips in old.items():
        for chip, boards in chips.items():
            for board, files in boards.items():
                if files and not manifest.get(fw_type, {}).get(chip, {}).get(board):
                    lost.append((fw_type, chip, board))
    assert not lost, f"manifest lost boards vs {base_ref}: {lost}"


def test_folder_outage_keeps_previous_entries(sl, tasks, manifest, tmp_path, monkeypatch):
    # Every source unavailable (rate limit + Sonoff non-JSON): the regenerated
    # manifest must still contain every board/type/file of the previous one.
    prev = tmp_path / "manifest.json"
    prev.write_text(json.dumps(manifest))
    monkeypatch.setattr(sl, "MANIFEST_FILE", str(prev))
    monkeypatch.setattr(sl, "TASK_FILE", str(SL / "task.json"))
    monkeypatch.setattr(sl, "SL_DIR", str(SL))
    monkeypatch.setattr(sl, "fetch_files_from_github", lambda *a, **k: None)
    monkeypatch.setattr(sl, "fetch_json_firmware_list", lambda *a, **k: None)
    sl.main()
    new = json.loads(prev.read_text())
    before = {(t, c, b, f) for t, cs in manifest.items() for c, bs in cs.items()
              for b, fs in bs.items() for f in fs}
    after = {(t, c, b, f) for t, cs in new.items() for c, bs in cs.items()
             for b, fs in bs.items() for f in fs}
    assert before - after == set()


def test_fetch_files_rate_limited_returns_none(sl, monkeypatch):
    class R:
        def raise_for_status(self):
            raise Exception("403 Client Error: rate limit exceeded")
    monkeypatch.setattr(sl.requests, "get", lambda *a, **k: R())
    monkeypatch.setattr(sl.time, "sleep", lambda s: None)
    assert sl.fetch_files_from_github("https://github.com/o/r/tree/main/x") is None


def test_folder_raw_prefix(sl):
    assert sl.folder_raw_prefix("https://github.com/o/r/tree/main/a/b") == \
        "https://raw.githubusercontent.com/o/r/main/a/b/"
