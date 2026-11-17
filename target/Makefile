# Interlink target build. Needs the QNX SDP 8.0 environment:
#   source ~/qnx806/qnxsdp-env.sh
#
#   make                         build everything into build/
#   make deploy                  copy binaries to the target (default: the
#                                vm/run.sh target at root@localhost:2222)
#   make clean

ARCH    ?= x86_64
CC      := qcc -Vgcc_nto$(ARCH)
CFLAGS  := -std=gnu11 -Wall -Wextra -O2 -g -Icommon
BUILD   := build

TARGET  ?= root@localhost
PORT    ?= 2222
DESTDIR ?= /data/interlink
SSHOPTS := -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR

PROGS := sensor_srv brake_ctl interlink_proxy interlink_sup ham_jobs ham_unreg
LIBS_sensor_srv := -lm
LIBS_interlink_proxy := -lsocket
LIBS_ham_jobs := -lham
LIBS_ham_unreg := -lham

BINS := $(addprefix $(BUILD)/,$(PROGS))

all: $(BINS)

$(BUILD)/%: %/*.c common/*.h | $(BUILD)
	$(CC) $(CFLAGS) -o $@ $(filter %.c,$^) $(LIBS_$*)

$(BUILD):
	mkdir -p $@

deploy: all
	ssh $(SSHOPTS) -p $(PORT) $(TARGET) mkdir -p $(DESTDIR)
	scp $(SSHOPTS) -P $(PORT) $(BINS) $(TARGET):$(DESTDIR)/

clean:
	rm -rf $(BUILD)

.PHONY: all deploy clean
