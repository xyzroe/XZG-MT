"""Tests for the TI firmware data (ti/) and .github/scripts/process_ti.py.

Static tests (a)-(d) check ti/task.json, the chip mapping, ti/manifest.json and
that nothing under ti/ is lost compared with the base branch.  The e2e test
runs the real pipeline in a temporary copy of the checkout (network needed);
skip it with SKIP_E2E=1.
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
TI = ROOT / "ti"
SCRIPT = ROOT / ".github" / "scripts" / "process_ti.py"
RAW = "https://raw.githubusercontent.com/xyzroe/XZG-MT/fw_files/ti"
TYPES = ("coordinator", "router", "thread")
KNOWN_CHIPS = {
    "CC2652P2_launchpad", "CC2652P2_other", "CC2652P7", "CC2674P10",
    "CC2652RB", "CC2652R7", "CC2652R", "CC2538",
}

# Z-Stack 20261207 + egony 202612 firmwares and their expected chip.
NEW_FILES = {
    ("coordinator", "CC1352P2_CC2652P_launchpad_coordinator_20261207.hex"): "CC2652P2_launchpad",
    ("coordinator", "CC1352P2_CC2652P_other_coordinator_20261207.hex"): "CC2652P2_other",
    ("coordinator", "CC1352P7_coordinator_20261207.hex"): "CC2652P7",
    ("coordinator", "CC2652R_coordinator_20261207.hex"): "CC2652R",
    ("coordinator", "CC2652R7_coordinator_20261207.hex"): "CC2652R7",
    ("coordinator", "CC2652RB_coordinator_20261207.hex"): "CC2652RB",
    ("coordinator", "CC2674P10_coordinator_20261207.hex"): "CC2674P10",
    ("coordinator", "znp_CC1352P_E72_20261211.hex"): "CC2652P2_other",
    ("coordinator", "znp_CC1352P_RFS_20261212.hex"): "CC2652P2_launchpad",
    ("coordinator", "znp_CC1352P7_RFS_20261212.hex"): "CC2652P7",
    ("coordinator", "znp_CC2674P10_E72_20261212.hex"): "CC2674P10",
    ("router", "CC1352P2_CC2652P_launchpad_router_20261207.hex"): "CC2652P2_launchpad",
    ("router", "CC1352P2_CC2652P_other_router_20261207.hex"): "CC2652P2_other",
    ("router", "CC1352P7_router_20261207.hex"): "CC2652P7",
    ("router", "CC2652R_router_20261207.hex"): "CC2652R",
    ("router", "CC2652R7_router_20261207.hex"): "CC2652R7",
    ("router", "CC2652RB_router_20261207.hex"): "CC2652RB",
    ("router", "CC2674P10_router_20261207.hex"): "CC2674P10",
}


def load_module():
    spec = importlib.util.spec_from_file_location("process_ti", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # must not run the pipeline on import
    return mod


@pytest.fixture(scope="module")
def ti():
    return load_module()


@pytest.fixture(scope="module")
def tasks():
    return json.loads((TI / "task.json").read_text())


@pytest.fixture(scope="module")
def manifest():
    return json.loads((TI / "manifest.json").read_text())


def manifest_entries(manifest):
    for fw_type, chips in manifest.items():
        for chip, files in chips.items():
            for name, entry in files.items():
                yield fw_type, chip, name, entry


def hex_files(base):
    return {(p.parent.name, p.name) for p in (base / "ti").rglob("*.hex")}


# ---------------------------------------------------------------- (a) task.json
def test_task_json_schema(tasks):
    assert isinstance(tasks, list) and tasks
    for t in tasks:
        assert set(t) == {"type", "link"}, t
        assert t["type"] in TYPES, t
        assert t["link"].startswith("https://"), t
        assert t["link"].endswith((".zip", ".hex")), t


def test_task_json_no_duplicate_links(tasks):
    links = [t["link"] for t in tasks]
    dups = sorted({l for l in links if links.count(l) > 1})
    assert not dups, dups


def test_task_json_contains_new_entries(tasks):
    have = {(t["type"], os.path.basename(t["link"])[:-4] + ".hex") for t in tasks}
    missing = sorted(set(NEW_FILES) - have)
    assert not missing, missing


# ---------------------------------------------------------------- (b) mapping
def test_import_has_no_side_effects(ti):
    assert callable(ti.resolve_chip) and callable(ti.main)
    assert isinstance(ti.chip_mapping, dict)


@pytest.mark.parametrize("key", sorted(NEW_FILES), ids=lambda k: k[1])
def test_resolve_chip_new_files(ti, key):
    assert ti.resolve_chip(key[1]) == NEW_FILES[key]


def test_every_task_link_maps_to_known_chip(ti, tasks):
    bad = {}
    for t in tasks:
        name = os.path.basename(t["link"])
        if re.fullmatch(r"[\d_]+\.(zip|hex)", name):
            # date-only bundle (e.g. 20240315_20240316.zip): the chip is in the
            # names of the files inside; covered by the manifest tests.
            continue
        name = name[:-4] + ".hex"
        chip = ti.resolve_chip(name)
        if chip not in KNOWN_CHIPS:
            bad[name] = chip
    assert not bad, bad


@pytest.mark.parametrize("name,chip", [
    ("CC2652R7_coordinator_20230507.hex", "CC2652R7"),
    ("CC2652R_coordinator_20230507.hex", "CC2652R"),
    ("CC2652RB_coordinator_20230507.hex", "CC2652RB"),
    ("CC1352P7_coordinator_20230507.hex", "CC2652P7"),
    ("znp_CC1352P7_RFS_20261212.hex", "CC2652P7"),
    ("znp_CC1352P_RFS_20261212.hex", "CC2652P2_launchpad"),
    ("znp_CC2652P_E72_20240710.hex", "CC2652P2_other"),
    ("CC1352P2_CC2652P_other_coordinator_20230507.hex", "CC2652P2_other"),
    ("SonoffZBPro_coord_20240710.hex", "CC2652P2_launchpad"),
    ("jh_2538_router_20210115.hex", "CC2538"),
])
def test_mapping_order_regressions(ti, name, chip):
    assert ti.resolve_chip(name) == chip


def test_mapping_r7_checked_before_r(ti):
    keys = list(ti.chip_mapping)
    assert keys.index("2652R7_") < keys.index("2652R_")


def test_manifest_chips_match_mapping(ti, manifest):
    bad = [(t, c, n, ti.resolve_chip(n)) for t, c, n, _ in manifest_entries(manifest)
           if ti.resolve_chip(n) != c]
    assert not bad, bad


# ---------------------------------------------------------------- (c) manifest
def test_manifest_types(manifest):
    assert set(manifest) <= set(TYPES)


def test_manifest_entries_consistent(manifest):
    errors = []
    for fw_type, chip, name, e in manifest_entries(manifest):
        if not (TI / fw_type / name).is_file():
            errors.append(f"missing file ti/{fw_type}/{name}")
        if e.get("link") != f"{RAW}/{fw_type}/{name}":
            errors.append(f"bad link {name}: {e.get('link')}")
        m = re.search(r"_(\d{8})\.hex$", name)
        if not m:
            errors.append(f"no date suffix: {name}")
        # ver is the date suffix; older entries keep a historical prefix
        # (e.g. "x4_20230507"), which process_ti.py preserves via setdefault.
        elif not re.fullmatch(r"(.+_)?\d{8}", e.get("ver", "")) or not e["ver"].endswith(m.group(1)):
            errors.append(f"bad ver {name}: {e.get('ver')}")
        if "460800" in name and e.get("baud") != "460800":
            errors.append(f"bad baud {name}: {e.get('baud')}")
        if e.get("baud") not in ("115200", "460800"):
            errors.append(f"bad baud {name}: {e.get('baud')}")
        if "notes" not in e:
            errors.append(f"no notes {name}")
    assert not errors, errors


def test_manifest_default_baud_for_pure_date_entries(manifest):
    # Entries whose ver is just the date were written by process_ti.py, so
    # baud follows its rule. Thread ot_rcp files are curated by hand (460800).
    bad = [n for t, c, n, e in manifest_entries(manifest)
           if t != "thread" and re.fullmatch(r"\d{8}", e["ver"])
           and e["baud"] != ("460800" if "460800" in n else "115200")]
    assert not bad, bad


def test_every_hex_is_in_manifest(manifest):
    listed = {(t, n) for t, _, n, _ in manifest_entries(manifest)}
    missing = sorted(hex_files(ROOT) - listed)
    assert not missing, missing


def test_manifest_file_names_unique_per_type(manifest):
    seen = {}
    for t, c, n, _ in manifest_entries(manifest):
        assert (t, n) not in seen, f"{t}/{n} listed under {seen[(t, n)]} and {c}"
        seen[(t, n)] = c


# ---------------------------------------------------------------- (d) preservation vs base
def _git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)


@pytest.fixture(scope="module")
def base_ref():
    ref = os.environ.get("BASE_REF") or "origin/fw_files"
    if _git("rev-parse", "--verify", "--quiet", ref + "^{commit}").returncode != 0:
        pytest.skip(f"base ref {ref} not available")
    return ref


def test_no_ti_file_deleted_or_renamed(base_ref):
    r = _git("diff", "--name-status", "-M", base_ref, "--", "ti/")
    assert r.returncode == 0, r.stderr
    bad = [l for l in r.stdout.splitlines() if l[:1] in ("D", "R")]
    assert not bad, bad


def test_base_manifest_entries_kept(base_ref, manifest):
    r = _git("show", f"{base_ref}:ti/manifest.json")
    assert r.returncode == 0, r.stderr
    base = json.loads(r.stdout)
    have = {(t, c, n) for t, c, n, _ in manifest_entries(manifest)}
    lost = sorted({(t, c, n) for t, c, n, _ in manifest_entries(base)} - have)
    assert not lost, lost


def test_base_task_links_kept(base_ref, tasks):
    r = _git("show", f"{base_ref}:ti/task.json")
    assert r.returncode == 0, r.stderr
    lost = sorted({t["link"] for t in json.loads(r.stdout)} - {t["link"] for t in tasks})
    assert not lost, lost


# ---------------------------------------------------------------- (e) e2e
@pytest.mark.e2e
@pytest.mark.skipif(os.environ.get("SKIP_E2E") == "1", reason="SKIP_E2E=1")
def test_e2e_pipeline_creates_new_files_and_keeps_old(tmp_path, manifest):
    work = tmp_path / "repo"
    shutil.copytree(ROOT, work, ignore=shutil.ignore_patterns(".git", "__pycache__", ".pytest_cache"))
    old_hex = hex_files(work)
    r = subprocess.run([sys.executable, str(work / ".github/scripts/process_ti.py")],
                       cwd=work, capture_output=True, text=True, timeout=1800)
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    new_manifest = json.loads((work / "ti/manifest.json").read_text())
    new_hex = hex_files(work)

    missing = sorted(set(NEW_FILES) - new_hex)
    assert not missing, f"new hex files not created: {missing}"
    for (fw_type, name), chip in NEW_FILES.items():
        e = new_manifest.get(fw_type, {}).get(chip, {}).get(name)
        assert e, f"{fw_type}/{chip}/{name} not in manifest"
        assert e["link"] == f"{RAW}/{fw_type}/{name}"
        assert e["ver"] == name[-12:-4]
        assert e["baud"] == "115200"

    assert not sorted(old_hex - new_hex), "old hex files lost"
    for fw_type, chip, name, entry in manifest_entries(manifest):
        assert new_manifest[fw_type][chip][name] == entry, f"{fw_type}/{chip}/{name} changed"
    # only .hex files and the two json files may remain under ti/
    junk = [p for p in (work / "ti").rglob("*") if p.is_file()
            and p.suffix != ".hex" and p.name not in ("manifest.json", "task.json")]
    assert not junk, junk
    print(f"e2e: {len(NEW_FILES)} new hex files found, {len(old_hex)} old hex files preserved")
