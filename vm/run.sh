#!/bin/bash
# Boot the QNX 8.0 target built by mkqnximage, without needing sudo.
#
# Uses QEMU user-mode networking with port forwards instead of a bridge:
#   localhost:2222 -> target:22    (ssh)
#   localhost:9000 -> target:9000  (interlink_proxy event/command port)
#
#   ./run.sh        foreground, serial console in this terminal (Ctrl-A X quits)
#   ./run.sh -h     headless, console log in output/qemu.out
#   ./run.sh stop   stop a headless target
#
# Build the image first:  see README.md in this directory.
cd "$(dirname "$0")" || exit 1

if [ "$1" = stop ]; then
    [ -f output/qemu.pid ] && kill "$(cat output/qemu.pid)" && rm -f output/qemu.pid
    exit 0
fi

if [ ! -f output/ifs.bin ]; then
    echo "No image in output/. Build it first (see README.md)." >&2
    exit 1
fi

if [ -w /dev/kvm ]; then
    cpu=(--enable-kvm --cpu host)
else
    echo "WARNING: no KVM access, timing will be unreliable." >&2
    cpu=(--cpu max)
fi

args=(
    -smp 2 "${cpu[@]}" -m 1G
    -drive file=output/disk-qemu.vmdk,if=ide,id=drv0
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp::9000-:9000
    -device virtio-net-pci,netdev=net0
    -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0
    -kernel output/ifs.bin
    -pidfile output/qemu.pid -nographic
)

if [ "$1" = -h ]; then
    rm -f output/qemu.out
    qemu-system-x86_64 "${args[@]}" -serial file:output/qemu.out >/dev/null </dev/null &
    echo "Target starting headless. Console: vm/output/qemu.out   ssh: ssh -p 2222 root@localhost"
else
    qemu-system-x86_64 "${args[@]}" -serial mon:stdio
    rm -f output/qemu.pid
fi
