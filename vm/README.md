# QNX target image

A QNX 8.0 x86_64 virtual machine for QEMU, built from the SDP with `mkqnximage`.
`local/options` and `local/snippets/` are committed. `output/` (the built disk)
and `local/misc_files/` (generated ssh host keys) are not.

## Prerequisite: HAM

The image includes QNX's High Availability Manager (`ham`, `hamctrl`,
`libham`), listed in `local/snippets/system_files.custom`. It is not in the
base SDP. Install it once from QNX Software Center: package
`com.qnx.qnx800.target.os_services.ham`.

## Build (once, or after changing options)

Rebuilding recreates the data partition, so run `make deploy` again afterwards.

```sh
source ~/qnx806/qnxsdp-env.sh
cd vm
mkqnximage --type=qemu --arch=x86_64 --hostname=interlink --cpu=2 --ram=1G \
           --ssh-ident=$HOME/.ssh/id_ed25519.pub --noprompt
```

## Run

```sh
./run.sh -h                      # headless; console log in output/qemu.out
ssh -p 2222 root@localhost       # log in (key-based, no password)
./run.sh stop
```

`run.sh` uses QEMU user-mode networking, so it needs no sudo. It forwards
`localhost:2222` to the target's ssh and `localhost:9000` to the Interlink
proxy port. Run `./run.sh` with no arguments for an interactive serial console.

`mkqnximage --run` also works but uses a bridge, which needs a one-time
`sudo ~/qnx806/host/common/mkqnximage/qemu/check-net`.

## Deploy the Interlink binaries

```sh
cd ../target && make deploy      # copies to /data/interlink on the target
```
