/*
 * ham_jobs -- register the two Interlink jobs with QNX 8.0 HAM.
 *
 * HAM has no text config file in QNX 8.0: entities, conditions and actions are
 * created through libham. This registrar mirrors what interlink_sup does with
 * posix_spawn/waitpid, but uses HAM's CONDDEATH + ham_action_restart().
 *
 * Build:  ntox86_64-gcc -o ham_jobs ham_jobs.c -lham
 * Run on target:  ham & ; /data/interlink/ham_jobs
 */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <ha/ham.h>

#define RESTART_DELAY_MS 100

static int add_job(const char *ename, const char *cmdline)
{
    ham_entity_t   *ehdl;
    ham_condition_t *chdl;
    ham_action_t   *ahdl;

    /* pid <= 0: HAM starts and monitors the process from the full cmdline. */
    ehdl = ham_attach(ename, 0, -1, cmdline, 0);
    if (ehdl == NULL) {
        fprintf(stderr, "ham_attach(%s): %s\n", ename, strerror(errno));
        return -1;
    }
    printf("ham_jobs: attached %s\n", ename);

    chdl = ham_condition(ehdl, CONDDEATH, "death", HREARMAFTERRESTART);
    if (chdl == NULL) {
        fprintf(stderr, "ham_condition(%s): %s\n", ename, strerror(errno));
        return -1;
    }

    /* Optional FIFO delay before restart. If the image's libham rejects a
     * NULL path, carry on: the restart action is the essential part. */
    ahdl = ham_action_waitfor(chdl, "restart_delay", NULL,
                              RESTART_DELAY_MS, HREARMAFTERRESTART);
    if (ahdl == NULL) {
        fprintf(stderr, "ham_jobs: warning: waitfor(%s): %s "
                        "(restarting immediately instead)\n",
                ename, strerror(errno));
    } else {
        ham_action_handle_free(ahdl);
    }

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

    if (ham_connect(0) != 0) {
        fprintf(stderr, "ham_connect: %s (is ham running?)\n", strerror(errno));
        return 1;
    }

    rc |= add_job("interlink_sensor_srv",
                  "/data/interlink/sensor_srv -m/dev/sensor_real");
    rc |= add_job("interlink_proxy",
                  "/data/interlink/interlink_proxy "
                  "-m/dev/sensor -u/dev/sensor_real -p9000");

    ham_disconnect(0);
    printf("ham_jobs: registration %s\n", rc ? "FAILED" : "complete");
    return rc ? 1 : 0;
}
