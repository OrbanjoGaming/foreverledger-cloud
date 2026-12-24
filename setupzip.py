# setupzip.py <setup.zip> <updater.zip> <out.zip>: puts the current updater scripts into the friends' installer.
import sys
import zipfile

setup, updater = zipfile.ZipFile(sys.argv[1]), zipfile.ZipFile(sys.argv[2])
new = {n: updater.read(n) for n in updater.namelist()}
done = set()
with zipfile.ZipFile(sys.argv[3], "w", zipfile.ZIP_DEFLATED, compresslevel=9) as out:
    for i in setup.infolist():
        name, data = i.orig_filename.replace("\\", "/"), setup.read(i)   # Windows PowerShell writes backslashes
        parts = name.split("/")
        if len(parts) == 3 and parts[1] == "Updater" and parts[2] in new:
            data = new[parts[2]]
            done.add(parts[2])
        info = zipfile.ZipInfo(name, i.date_time)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = i.external_attr
        out.writestr(info, data)
if done != set(new):
    sys.exit("installer is missing: " + ", ".join(sorted(set(new) - done)))
print(f"Installer rebuilt with {len(done)} current updater scripts")
