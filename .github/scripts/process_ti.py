import json
import os
import requests
from zipfile import ZipFile, BadZipFile
import re
from datetime import datetime
import shutil
import time

DATE_PATTERN = re.compile(r'_(\d{4}[01]\d[0-3]\d)')

def remove_macosx_artifacts(directory):
    for root, dirs, files in os.walk(directory, topdown=False):
        for name in dirs:
            if name == "__MACOSX":
                shutil.rmtree(os.path.join(root, name))
                print(f"Removed directory: {os.path.join(root, name)}")
        for name in files:
            if name.startswith("._"):
                os.remove(os.path.join(root, name))
                print(f"Removed file: {os.path.join(root, name)}")

DOWNLOAD_ATTEMPTS = 3


def fetch(url, attempts=DOWNLOAD_ATTEMPTS, backoff=2.0, timeout=60):
    """GET with retries and exponential backoff; 404/410 are not retried."""
    for attempt in range(1, attempts + 1):
        try:
            response = requests.get(url, timeout=timeout)
            response.raise_for_status()
            return response
        except requests.RequestException as e:
            status = getattr(getattr(e, "response", None), "status_code", None)
            if status in (404, 410) or attempt == attempts:
                raise
            wait = backoff * 2 ** (attempt - 1)
            print(f"Retry {attempt}/{attempts - 1} for {url} in {wait:.0f}s: {e}")
            time.sleep(wait)


def download_and_extract(url, extract_to):
    """Download url into extract_to (unpacking zips).

    Returns the list of file paths produced by this download (empty on error).
    """
    print(url)
    produced = []
    try:
        response = fetch(url)
        file_name = os.path.basename(url)
        file_path = os.path.join(extract_to, file_name)
        
        with open(file_path, "wb") as f:
            f.write(response.content)
        
        if file_name.endswith('.zip'):
            try:
                with ZipFile(file_path, "r") as zip_ref:
                    for zip_info in zip_ref.infolist():
                        zip_ref.extract(zip_info, extract_to)
                        extracted_path = os.path.join(extract_to, zip_info.filename)
                        date_time = datetime(*zip_info.date_time)
                        mod_time = date_time.timestamp()
                        os.utime(extracted_path, (mod_time, mod_time))
                        if not zip_info.is_dir():
                            produced.append(os.path.normpath(extracted_path))
                        print(f"Extracted {zip_info.filename} to {extract_to}")
                os.remove(file_path)
                remove_macosx_artifacts(extract_to)
            except BadZipFile as e:
                print(f"Error unpacking archive: {e}")
        else:
            print(f"Downloaded file saved to {file_path}")
            produced.append(os.path.normpath(file_path))
    except requests.RequestException as e:
        status = getattr(getattr(e, "response", None), "status_code", None)
        if status in (404, 410):
            print(f"⚠️ WARNING: upstream link is dead (HTTP {status}), keeping the existing hex/manifest entry: {url}")
        else:
            print(f"Error downloading from {url}: {e}")
    return produced


def update_manifest(root, file, chip, version, notes=None):
    """Add/refresh a manifest entry.

    notes: optional notes from ti/task.json; when given it overwrites the
    manifest notes, otherwise existing (hand-written) notes are kept.
    """
    manifest_path = os.path.join("ti", "manifest.json")
    link = f"https://raw.githubusercontent.com/xyzroe/XZG-MT/fw_files/{root}/{file}"
    root = root.replace("ti/", "")
    baud = "460800" if "460800" in file else "115200"
    data = {chip: {file: {"ver": version, "link": link, "notes": notes or "", "baud": baud}}}
    if os.path.exists(manifest_path):
        with open(manifest_path, "r+") as f:
            manifest = json.load(f)
            if root not in manifest:
                manifest[root] = {}
            if chip not in manifest[root]:
                manifest[root][chip] = {}
            if file not in manifest[root][chip]:
                manifest[root][chip][file] = data[chip][file]
            else:
                manifest[root][chip][file].setdefault("ver", data[chip][file]["ver"])
                manifest[root][chip][file]["link"] = data[chip][file]["link"]
                manifest[root][chip][file].setdefault("notes", "")
                manifest[root][chip][file].setdefault("baud", baud)
            if notes:
                manifest[root][chip][file]["notes"] = notes
            f.seek(0)
            json.dump(manifest, f, indent=4)
            f.truncate()
    else:
        with open(manifest_path, "w") as f:
            json.dump({root: data}, f, indent=4)

def find_date_in_filename(filename):
    match = DATE_PATTERN.search(filename)
    match_str = match
    if match_str == None:
        match_str = "None"
    else:
        match_str = str(match.group(1))
    return match.group(1) if match else None

def append_date_to_filename(filepath, date_str):
    directory, filename = os.path.split(filepath)
    name, ext = os.path.splitext(filename)
    name = DATE_PATTERN.sub('', name)
    new_filename = f"{name}_{date_str}{ext}"
    new_filepath = os.path.join(directory, new_filename)
    os.rename(filepath, new_filepath)
    return new_filepath

def get_creation_date(filepath):
    return datetime.fromtimestamp(os.path.getmtime(filepath)).strftime('%Y%m%d')


# Order matters: the first key found in the file name wins
# (e.g. "2652R7_" must be checked before "2652R_").
chip_mapping = {
    "CC2652P_launchpad": "CC2652P2_launchpad",
    "1352P_RFS": "CC2652P2_launchpad",
    "2652P_RFS": "CC2652P2_launchpad",
    "CC2652PSIP": "CC2652P2_launchpad",
    "SonoffZBPro": "CC2652P2_launchpad",
    "2652P_other": "CC2652P2_other",
    "1352P_E72": "CC2652P2_other",
    "2652P_E72": "CC2652P2_other",
    "1352P7": "CC2652P7",
    "2674P10": "CC2674P10",
    "2652RB_": "CC2652RB",
    "2538": "CC2538",
    "2652R7_": "CC2652R7",
    "2652R_": "CC2652R",
}


def resolve_chip(filename):
    """Return the manifest chip name for a .hex file name."""
    parts = filename.split("_")
    current_chip = "_".join(
        parts[:-1]
    )  # Chip is everything before the date part

    chip = None
    for key, value in chip_mapping.items():
        if key in current_chip:
            chip = value
            break

    if chip is None:
        chip = current_chip
    return chip


def clean_directory(directory):
    print("🧹 Cleaning directory...")
    for root, dirs, files in os.walk(directory):
        for file in files:
            if not (file.endswith(".hex") or file == "manifest.json" or file == "task.json"):
                os.remove(os.path.join(root, file))
                print(f"Removed file: {os.path.join(root, file)}")


def main():
    with open("ti/task.json", "r") as f:
        print("⬇️ Downloading files...")
        tasks = json.load(f)
    # path of every file produced by a task that carries "notes" -> notes
    task_notes = {}
    for task in tasks:
        dir_path = os.path.join("ti", task["type"])
        os.makedirs(dir_path, exist_ok=True)
        produced = download_and_extract(task["link"], dir_path)
        if task.get("notes"):
            for path in produced:
                task_notes[path] = task["notes"]

    print("📝 Updating filenames...")
    for root, dirs, files in os.walk("ti"):
        for file in files:
            if file.endswith(".hex"):
                # print(file)
                hex_path = os.path.join(root, file)
                name, ext = os.path.splitext(file)
                # Check if filename ends with a date
                if not re.search(r'_\d{8}$', name):
                    date_str = find_date_in_filename(name)
                    # print(date_str)
                    # print(file)
                    if date_str == None:
                        corresponding_hex = hex_path[:-4] + ".hex"
                        if os.path.exists(corresponding_hex):
                            date_str = get_creation_date(corresponding_hex)
                    if date_str:
                        new_hex_path = append_date_to_filename(hex_path, date_str)
                        old_key = os.path.normpath(hex_path)
                        if old_key in task_notes:
                            task_notes[os.path.normpath(new_hex_path)] = task_notes.pop(old_key)
                        file = os.path.basename(new_hex_path)
                        print(file + ' renamed - ' + new_hex_path)
                # else:
                #     print('OK')

    print("📄 Updating manifest...")
    for root, dirs, files in os.walk("ti"):
        for file in files:
            if file.endswith(".hex"):
                #print(file)
                hex_path = os.path.join(root, file)
                # Extract chip and version from the file name
                parts = file.split("_")

                chip = resolve_chip(file)

                version = parts[-1].split(".")[
                    0
                ]  # Assuming the version is the last part before '.hex'
                update_manifest(root, file, chip, version,
                                task_notes.get(os.path.normpath(hex_path)))

    # Calling the clean_directory function to remove unwanted files
    clean_directory("ti")


if __name__ == "__main__":
    main()
