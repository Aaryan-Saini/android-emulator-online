#!/system/bin/sh
# Runs inside a Light phone with ARM translation (as root) while `npm run setup` builds its snapshot.
# The translation's files are in an overlay on the system disk's small "scratch" partition. The emulator attaches that
# disk read-only, so the overlay's first write fails and that partition stops: its files can still be read, but not
# memory-mapped ("Failed to load native bridge implementation: ... phdr mmap failed: I/O error"). The files that get
# mapped (libraries and programs) are copied to /data, which is writable, and mounted over their places.
set -e
D=/data/handset-arm
rm -rf "$D"
mkdir -p "$D/lib64" "$D/bin"
LIBS=$(ls /system/lib64 | grep -E '^(libndk_translation|libberberis).*\.so$')
BINS=$(ls /system/bin | grep '^ndk_translation' || true)
for f in $LIBS; do cat "/system/lib64/$f" > "$D/lib64/$f"; done
mkdir -p "$D/lib64/arm64" "$D/bin/arm64"
for f in $(ls /system/lib64/arm64); do cat "/system/lib64/arm64/$f" > "$D/lib64/arm64/$f"; done
for f in $(ls /system/bin/arm64); do cat "/system/bin/arm64/$f" > "$D/bin/arm64/$f"; done
for f in $BINS; do cat "/system/bin/$f" > "$D/bin/$f"; done

chown -R root:root "$D"
chown root:shell "$D/bin/arm64" "$D"/bin/arm64/* $(for f in $BINS; do echo "$D/bin/$f"; done)
chmod 755 "$D" "$D/lib64" "$D/bin" "$D/lib64/arm64" "$D/bin/arm64"
chmod 644 "$D"/lib64/*.so "$D"/lib64/arm64/*
chmod 755 "$D"/bin/arm64/* $(for f in $BINS; do echo "$D/bin/$f"; done)
chcon -R u:object_r:system_file:s0 "$D"
chcon -R u:object_r:system_lib_file:s0 "$D/lib64"

# Check the copies against what they replace (reading works; only mapping does not).
for f in $LIBS; do cmp -s "$D/lib64/$f" "/system/lib64/$f" || { echo "copy differs: $f"; exit 1; }; done
for f in $(ls /system/bin/arm64); do cmp -s "$D/bin/arm64/$f" "/system/bin/arm64/$f" || { echo "copy differs: arm64/$f"; exit 1; }; done

for f in $LIBS; do mount -o bind "$D/lib64/$f" "/system/lib64/$f"; done
mount -o bind "$D/lib64/arm64" /system/lib64/arm64
mount -o bind "$D/bin/arm64" /system/bin/arm64
for f in $BINS; do mount -o bind "$D/bin/$f" "/system/bin/$f"; done
echo "MOUNTED $(echo $LIBS | wc -w) libraries, $(ls $D/lib64/arm64 | wc -l) ARM libraries, $(ls $D/bin/arm64 | wc -l) ARM programs"
