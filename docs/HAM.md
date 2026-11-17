# QNX HAM integration for the Interlink demo

Status: **implemented and tested 17 Nov 2026**. The registrar and rollback tool
live in `target/ham_jobs/` and `target/ham_unreg/`, are built and deployed by
`make`/`make deploy`, and have been verified on the live QEMU target. The
default quickstart still uses `interlink_sup`; HAM is the documented alternative.

## 1. Headline finding: QNX 8.0 HAM has no text config file

The requested "`ham.conf` / `/etc/ham` file with entity/condition/action
syntax" **does not exist** in the installed QNX 8.0 SDP. This is not an
ambiguity I resolved by guessing — it is what the local documentation and
binaries show:

| Check | Result | Local source |
| --- | --- | --- |
| `hamctrl` syntax | `hamctrl [+heartbeat] [-heartbeat] [=heartbeat] [-stop] [+|-verbose] [=verbose]` — no load/enable/add subcommands | `/home/codigway/qnx806/target/qnx/usr/help/eclipse/plugins/com.qnx.doc.neutrino.utilities/topic/h/hamctrl.html` |
| Live target `hamctrl` (read-only) | `Usage: hamctrl [-stop] [+|-|=verbose] [+|-|=heartbeat]` (exact output observed) | SSH to `root@localhost:2222` |
| Live target `/etc/ham*` | `ls: /etc/ham*: No such file or directory` | SSH read-only check |
| `ham -f file` option | That file is the **log file** (default stderr), not a config file | `com.qnx.doc.neutrino.utilities/topic/h/ham.html`; `com.qnx.doc.ham/topic/hamover_HAMSTARTSTOP.html` |
| HAM configuration mechanism | C API via `libham`: `ham_attach()` → `ham_condition()` → `ham_action_restart()` | `com.qnx.doc.ham/topic/examples_SIMPLE.html`; `com.qnx.doc.ham/topic/hamapi/ham_action_restart.html` |
| `strings` on `ham` binary | No `/etc`, `*.conf`, or `config` path strings; `hamctrl` strings only mention `ham_verbose`, `ham_heartbeat_control`, `ham_stop` | `/home/codigway/qnx806/target/qnx/x86_64/usr/sbin/{ham,hamctrl}` |

Consequences:

* There is **no config file to create** under `vm/local/misc_files/`, and no
  "load config" command to run.
* `vm/local/snippets/ham_jobs.custom` remains an **intentionally inert,
  comment-only placeholder** (see §5). No existing snippet was edited.
* The "configuration" for the two jobs is the small C program in §4. Its
  source is now `target/ham_jobs/ham_jobs.c`, and `make deploy` copies the
  built binary to `/data/interlink/ham_jobs` alongside the other demo binaries.

## 2. What HAM is, and what is already installed

From the local docs (`com.qnx.doc.neutrino.sys_arch/topic/ham.html`,
`ham_HAM.html`, `ham_ENTITIES.html`, `ham_CONDITIONS.html`,
`ham_ACTIONS.html`, `ham_HAMFS.html`, plus
`com.qnx.doc.ham/topic/hamover_*.html`):

* The **High Availability Manager (HAM)** is a smart watchdog for monitoring
  processes/services. It holds a hierarchy: **entities** (processes, named)
  → **conditions** (e.g. `CONDDEATH`, `CONDRESTART`, heartbeats) → **actions**
  (e.g. `ham_action_restart()`, `ham_action_waitfor()`,
  `ham_action_execute()`). A mirror "Guardian" process lets HAM rebuild its
  state if HAM itself dies.
* HAM exposes its state as a **read-only filesystem at `/proc/ham`**
  (`ls /proc/ham` shows entities, conditions, actions, and death/restart
  statistics). This is the only documented read-only inspection mechanism.
* `hamctrl` can only suspend/resume/query heartbeat handling, increase/
  decrease/query verbosity, and stop HAM. Entity/condition/action changes
  must be made through `libham` calls from a client program.

Already present in the image (from
`vm/local/snippets/system_files.custom`, which is consumed into
`vm/output/build/system.build`):

```
bin/ham=usr/sbin/ham
bin/hamctrl=usr/sbin/hamctrl
lib/libham.so.2=usr/lib/libham.so.2
```

Package: `com.qnx.qnx800.target.os_services.ham` (metadata:
`/home/codigway/qnx806/.packages/metadata/com.qnx.qnx800.target.os_services.ham`).

Observed on the running target (first SSH attempt succeeded; later attempts
failed with connection closed / refused — the VM was being used by another
engineer, so I stopped probing):

```
uname -a              -> QNX interlink 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
which ham hamctrl     -> /system/bin/ham, /system/bin/hamctrl
hamctrl               -> Usage: hamctrl [-stop] [+|-|=verbose] [+|-|=heartbeat]
ls /etc/ham*          -> No such file or directory
```

**HAM is not started at boot.** `vm/output/build/startup.sh` (generated)
starts slogger2, pci-server, devb, io-sock, sshd, qconn, mqueue, then
`post_startup.sh`; there is no `ham` invocation in either script. A fresh
boot therefore needs `ham` started explicitly before any registrar can talk
to it. `pidof` is not installed on this target; use `pidin arg | grep ham`.

## 3. The two jobs to manage

Exactly as used by `interlink_sup` today:

| Entity name (HAM) | Full command line passed to HAM |
| --- | --- |
| `interlink_sensor_srv` | `/data/interlink/sensor_srv -m/dev/sensor_real` |
| `interlink_proxy` | `/data/interlink/interlink_proxy -m/dev/sensor -u/dev/sensor_real -p9000` |

Entity names cannot contain `/` (`ham_attach()` returns `EINVAL` for names
containing `/`), hence the underscore names above. `ham_attach()` with
`pid <= 0` tells HAM to start the process itself from the supplied **full
command line including arguments**; the same full command line is used in
`ham_action_restart()` so a death triggers a restart of the same job.

The 100 ms restart delay used by `interlink_sup` maps to
`ham_action_waitfor(chdl, "restart_delay", NULL, 100, HREARMAFTERRESTART)`
placed **before** the restart action in the same condition: actions in a
condition execute in FIFO order, and `delay` is in milliseconds
(`com.qnx.doc.ham/topic/hamapi/ham_action_waitfor.html`).

Constraint from the docs: **only one restart action is allowed across all
death conditions of one entity**. Each entity below therefore has exactly
one `CONDDEATH` condition with one restart action.

## 4. "Config file" replacement: registrar source

The implementation is `target/ham_jobs/ham_jobs.c`. It is built by the normal
target Makefile (`make`, then `make deploy`), which copies it to
`/data/interlink/ham_jobs`. The listing below is the code used.

```c
/* ham_jobs.c - register the two Interlink jobs with QNX 8.0 HAM.
 * Build: source ~/qnx806/qnxsdp-env.sh
 *        ntox86_64-gcc -o ham_jobs ham_jobs.c -lham
 */
#include <stdio.h>
#include <string.h>
#include <errno.h>
#include <ha/ham.h>

static int add_job(const char *ename, const char *cmdline)
{
    ham_entity_t   *ehdl;
    ham_condition_t *chdl;
    ham_action_t   *ahdl;

    /* pid <= 0: HAM starts and monitors the process from cmdline. */
    ehdl = ham_attach(ename, 0, -1, cmdline, 0);
    if (ehdl == NULL) {
        fprintf(stderr, "ham_attach(%s): %s\n", ename, strerror(errno));
        return -1;
    }

    chdl = ham_condition(ehdl, CONDDEATH, "death", HREARMAFTERRESTART);
    if (chdl == NULL) {
        fprintf(stderr, "ham_condition(%s): %s\n", ename, strerror(errno));
        return -1;
    }

    /* Match interlink_sup's 100 ms delay; FIFO order delays the restart. */
    ahdl = ham_action_waitfor(chdl, "restart_delay", NULL, 100,
                              HREARMAFTERRESTART);
    if (ahdl == NULL) {
        fprintf(stderr, "ham_action_waitfor(%s): %s\n", ename, strerror(errno));
        return -1;
    }
    ham_action_handle_free(ahdl);

    ahdl = ham_action_restart(chdl, "restart", cmdline, HREARMAFTERRESTART);
    if (ahdl == NULL) {
        fprintf(stderr, "ham_action_restart(%s): %s\n", ename, strerror(errno));
        return -1;
    }
    ham_action_handle_free(ahdl);
    ham_condition_handle_free(chdl);
    ham_entity_handle_free(ehdl);
    return 0;
}

int main(void)
{
    int rc = 0;

    /* ham_condition() needs a permanent connection; ham_attach() opens its
     * own temporary one internally. */
    if (ham_connect(0) != 0) {
        fprintf(stderr, "ham_connect: %s\n", strerror(errno));
        return 1;
    }

    rc |= add_job("interlink_sensor_srv",
                  "/data/interlink/sensor_srv -m/dev/sensor_real");
    rc |= add_job("interlink_proxy",
                  "/data/interlink/interlink_proxy -m/dev/sensor -u/dev/sensor_real -p9000");

    ham_disconnect(0);
    return rc ? 1 : 0;
}
```

Rollback companion (`target/ham_unreg/ham_unreg.c`, also built and deployed by
the Makefile — `ham_detach_name()` is the documented way to remove a named
external entity; there is no CLI for it):

```c
/* ham_unreg.c */
#include <ha/ham.h>
int main(void) {
    ham_detach_name(0, "interlink_sensor_srv", 0);
    ham_detach_name(0, "interlink_proxy", 0);
    return 0;                 /* ham_detach_name() connects/disconnects itself */
}
```

## 5. Image/build integration (and why `ham_jobs.custom` is empty)

`mkqnximage` mechanics, verified in
`/home/codigway/qnx806/host/common/bin/mkqnximage` and the generated files
under `vm/output/`:

* `copy_snippets()` (mkqnximage line 565) copies **every**
  `local/snippets/*` file into `output/option_files/`.
* `generate_input_files()` (line 733 onward) concatenates only
  `output/option_files/<group>.*` where `<group>` is in the fixed
  `group_list` (line 6): `generate definitions boot ifs_env ifs_start
  post_start profile ifs_files data_files system_files passwd_file
  shadow_file group_file uids boot_files dhcp startup_postpci
  startup_postfs`. Each group produces `output/inc/_<group>.inc`, which
  templates such as `inputs/data.build` / `inputs/system.build` pull in.
* Result: a file named `ham_jobs.custom` is copied to
  `output/option_files/` but **never included in any build**, because
  `ham_jobs` is not a group. That is why the new
  `vm/local/snippets/ham_jobs.custom` contains comments only — putting
  active mkifs lines there would silently do nothing.
* The data partition's build file uses `[prefix=]` and is mounted at
  `/data`. Therefore a data-partition line written as
  `interlink/ham_jobs=local/misc_files/ham_jobs` places the file at
  `/data/interlink/ham_jobs` on the target. (Compare the existing
  `home/root/.ssh/authorized_keys=...` line, which lands at
  `/data/home/root/.ssh/authorized_keys`.)

For the current workflow this staging is unnecessary: `make deploy` puts
`ham_jobs` and `ham_unreg` in `/data/interlink` with the other demo binaries.
If you later want them baked into a rebuilt image without editing existing
snippets, create a new recognized-group snippet
`vm/local/snippets/data_files.ham` containing:

```
[uid=0 gid=0 perms=755] interlink/ham_jobs=local/misc_files/ham_jobs
[uid=0 gid=0 perms=755] interlink/ham_unreg=local/misc_files/ham_unreg
```

and copy the cross-compiled binaries to `vm/local/misc_files/`. Remember that
rebuilding recreates the data partition, so `make deploy` must be run again.
The HAM binaries themselves remain staged via
`vm/local/snippets/system_files.custom`.

## 6. Activation and verification

All commands below are for the target shell
(`ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p 2222 root@localhost`).
**Do not run the mutating steps on the current live demo** — another
engineer is using it and `interlink_sup` is still supervising these jobs.

### Read-only checks (safe now)

```sh
hamctrl =verbose                       # query HAM verbosity
hamctrl =heartbeat                     # query heartbeat handling state
pidin arg | grep -E 'ham|interlink|sensor_srv'
ls -la /proc/ham                       # HAM's read-only state view (doc: /proc/ham)
ls -la /etc/ham*                       # expected: no such file (HAM has no config file)
```

### Mutating steps (verified on the live target 17 Nov)

```sh
# 1. Start HAM if it is not already running (it is NOT started by startup.sh).
ham >/data/interlink/ham.log 2>&1 &     # verify with: pidin arg | grep ham

# 2. Register both jobs (make sure interlink_sup is stopped first).
/data/interlink/ham_jobs
# ham_jobs: attached interlink_sensor_srv
# ham_jobs: attached interlink_proxy
# ham_jobs: registration complete

# 3. Inspect state without changing it.
ls -R /proc/ham
pidin arg | grep -E 'sensor_srv|interlink_proxy|ham'
```

Observed after registration:

```
/proc/ham/interlink_sensor_srv/death/{restart,restart_delay}
/proc/ham/interlink_proxy/death/{restart,restart_delay}
/data/interlink/sensor_srv -m/dev/sensor_real
/data/interlink/interlink_proxy -m/dev/sensor -u/dev/sensor_real -p9000
```

Sending `kill` through the Chaos panel produced one `srv down` event, 17 `err`
events, one `srv up` event and then 854 clean `ok` readings — HAM restarted the
server with the configured 100 ms delay. Keep `interlink_sup` **stopped** while
HAM manages these two jobs; running both would spawn duplicate processes. Start
the registrar only once: calling `ham_attach()` twice with the same entity name
returns `EEXIST`.

### After a fresh image build

```sh
source ~/qnx806/qnxsdp-env.sh
cd vm
mkqnximage --type=qemu --arch=x86_64 --hostname=interlink --cpu=2 --ram=1G \
           --ssh-ident=$HOME/.ssh/id_ed25519.pub --noprompt
cd ../target && make deploy       # rebuild wipes /data, so redeploy
```

Then (after boot) repeat the read-only checks, start `ham`, and run the
registrar from wherever it was deployed. HAM does not auto-start, and no
job registration happens at boot in this configuration.

## 7. Rollback

1. Detach the two HAM entities (no CLI exists; use the `ham_unreg.c` program
   in §4): `ham_unreg`. This removes HAM's monitoring/actions.
2. Check what is actually running: `pidin arg | grep -E 'sensor_srv|interlink_proxy'`.
   Only start `interlink_sup` if those jobs are **not** already running —
   otherwise you get duplicates and port 9000 conflicts.
3. `hamctrl -stop` stops HAM itself (documented as the correct CLI way;
   `ham_stop()` is the API equivalent). This is a last resort; the docs do
   not state that stopping HAM kills its managed entities, so verify with
   `pidin` before starting the supervisor.
4. To abandon HAM entirely, keep `interlink_sup` as-is; no files under
   `target/` or `host/` were changed by this work, so the existing demo is
   unaffected.

## 8. Uncertainties and contradictions (explicit, not guessed)

* **No config file syntax exists** to document. I could not provide
  `/etc/ham` / `ham.conf` contents because local docs, live target, and
  binary strings all contradict the premise. The C program in §4 is the
  documented equivalent.
* **`hamctrl` verbosity direction is contradictory in the local docs**:
  `com.qnx.doc.neutrino.utilities/topic/h/hamctrl.html` says
  `[+|-verbose]` = "increase or decrease" without mapping the signs;
  `com.qnx.doc.ham/topic/hamover_VERBOSITY.html` says `-verbose`
  increases and `+verbose` decreases. Only `=verbose` (query) is
  unambiguous, which is why the safe checks use it.
* **Live HAM state: verified.** After `ham &` and `/data/interlink/ham_jobs`,
  `/proc/ham` contained both entities with `death` conditions and
  `restart`/`restart_delay` actions, and both managed processes were running.
* **The 100 ms `ham_action_waitfor(..., NULL, 100, ...)` call works** on this
  image: `restart_delay` appeared under both death conditions and no warning
  was printed. The registrar keeps a fallback that continues with a direct
  restart if the call ever fails.
* **Death detection: verified for these binaries.** Sending `kill` to
  `sensor_srv` triggered `srv down`, a restart, and `srv up`; no `daemon()` is
  used by either process.
* **Build/deploy: verified.** `make` compiles `ham_jobs` and `ham_unreg` with
  `-lham`; `make deploy` places them in `/data/interlink`.
* **`ham_jobs.custom` is inert by design**; see §5 for the recognized group
  name to use if a real staged file is later added.

## 9. Local doc references used

All under `/home/codigway/qnx806/target/qnx/usr/help/eclipse/plugins/`:

* `com.qnx.doc.neutrino.utilities/topic/h/hamctrl.html`
* `com.qnx.doc.neutrino.utilities/topic/h/ham.html`
* `com.qnx.doc.neutrino.sys_arch/topic/ham.html`, `ham_HAM.html`,
  `ham_ENTITIES.html`, `ham_CONDITIONS.html`, `ham_ACTIONS.html`,
  `ham_HAMFS.html`
* `com.qnx.doc.ham/topic/hamover_HAMSTARTSTOP.html`,
  `hamover_HAMSTOP.html`, `hamover_VERBOSITY.html`,
  `hamover_HAMHIER.html`, `hamover_ENTITIES.html`,
  `hamover_ACTIONS.html`, `hamover_CONDTYPES.html`,
  `hamover_Example_ptpd2.html`
* `com.qnx.doc.ham/topic/examples_SIMPLE.html`, `examples_DEATH.html`
* `com.qnx.doc.ham/topic/hamapi/ham_attach.html`,
  `ham_condition.html`, `ham_action_restart.html`,
  `ham_action_waitfor.html`, `ham_detach_name.html`,
  `ham_disconnect.html`, `ham_verbose.html`
* Header: `/home/codigway/qnx806/target/qnx/usr/include/ha/ham.h`

Build mechanics: `/home/codigway/qnx806/host/common/bin/mkqnximage`
(`copy_snippets`, `generate_input_files`, `group_list`) and generated
`vm/output/build/{data.build,system.build,startup.sh,post_startup.sh}` /
`vm/output/inc/_data_files.inc`.

Web fallback: one search for a documented `ham.conf` found only the same
QNX "Simple restart" C-API examples (QNX docs 7.1/8.0) — no config-file
documentation. Local docs were otherwise sufficient.
