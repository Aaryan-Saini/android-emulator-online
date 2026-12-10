#!/system/bin/sh
# Runs inside the Light phone being built (as root, after `adb remount`), from scripts/light-arm.js.
# Installs the ARM translation files pushed to /data/local/tmp/arm (copied from the Standard phone) and switches the
# translation on. Arguments: <abi list> <native bridge library> <isa for arm64> [translation version]
set -e
S=/data/local/tmp/arm
ABIS="$1"
BRIDGE="$2"
ISA="$3"
VERSION="$4"

cp "$S"/lib64/*.so /system/lib64/
mkdir -p /system/lib64/arm64 /system/bin/arm64 /system/etc/binfmt_misc
cp "$S"/lib64/arm64/* /system/lib64/arm64/
cp "$S"/bin/arm64/* /system/bin/arm64/
for f in $(ls "$S"/bin); do [ -f "$S/bin/$f" ] && cp "$S/bin/$f" /system/bin/; done
cp "$S"/etc/*.txt /system/etc/
cp "$S"/etc/init/* /system/etc/init/
cp "$S"/etc/binfmt_misc/* /system/etc/binfmt_misc/

for f in $(ls "$S"/lib64 | grep '\.so$'); do chown root:root "/system/lib64/$f"; chmod 644 "/system/lib64/$f"; done
for f in $(ls "$S"/bin); do [ -f "$S/bin/$f" ] && chown root:shell "/system/bin/$f" && chmod 755 "/system/bin/$f"; done
for f in $(ls "$S"/etc | grep '\.txt$'); do chown root:root "/system/etc/$f"; chmod 644 "/system/etc/$f"; done
for f in $(ls "$S"/etc/init); do chown root:root "/system/etc/init/$f"; chmod 644 "/system/etc/init/$f"; done
chown -R root:root /system/lib64/arm64 /system/etc/binfmt_misc
chmod 644 /system/lib64/arm64/* /system/etc/binfmt_misc/*
chown root:shell /system/bin/arm64 /system/bin/arm64/*
chmod 755 /system/bin/arm64/*
# 755, not 751 as on the Standard phone: these files live in an overlay over the read-only system, and the overlay
# refuses an app's first look-up of a file in a folder it may not list ("unable to open the file
# /system/bin/arm64/app_process64: Permission denied" at every ARM app's start until something else had read it).
chmod 755 /system/lib64/arm64 /system/bin/arm64 /system/etc/binfmt_misc
restorecon -R /system/lib64/arm64 /system/bin/arm64 /system/etc/binfmt_misc
for f in $(ls "$S"/lib64 | grep '\.so$'); do restorecon "/system/lib64/$f"; done
for f in $(ls "$S"/bin); do [ -f "$S/bin/$f" ] && restorecon "/system/bin/$f"; done
for f in $(ls "$S"/etc | grep '\.txt$'); do restorecon "/system/etc/$f"; done
for f in $(ls "$S"/etc/init); do restorecon "/system/etc/init/$f"; done

# Settings read at start: which processor types apps may use, and the translation library.
setp() {
  if grep -q "^$2=" "$1"; then sed -i "s|^$2=.*|$2=$3|" "$1"; else echo "$2=$3" >> "$1"; fi
}
for f in /system/build.prop /vendor/build.prop /vendor/odm/etc/build.prop /odm/etc/build.prop /product/etc/build.prop /system_ext/etc/build.prop; do
  [ -f "$f" ] || continue
  grep -qE '^ro\.([a-z_]+\.)?product\.cpu\.abilist(64)?=' "$f" || continue
  sed -i -E "s|^(ro\.([a-z_]+\.)?product\.cpu\.abilist(64)?)=.*|\1=$ABIS|" "$f"
done
P=/system/build.prop
setp $P ro.dalvik.vm.native.bridge "$BRIDGE"
setp $P ro.dalvik.vm.isa.arm64 "$ISA"
setp $P ro.enable.native.bridge.exec 1
[ -n "$VERSION" ] && setp $P ro.ndk_translation.version "$VERSION"
sync
echo "INSTALLED"
