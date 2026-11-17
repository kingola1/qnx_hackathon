/*
 * interlink_sup -- minimal supervisor for the Interlink demo binaries.
 *
 * Spawns sensor_srv and interlink_proxy, waits for either to die, then
 * restarts it after a short backoff. This is the small fallback described in
 * DESIGN.md section 3.5; HAM can be used instead on a fully configured image.
 *
 *   interlink_sup [-d dir] [-m mount] [-u upstream] [-p port]
 *
 * Defaults: dir=/data/interlink, mount=/dev/sensor,
 *           upstream=/dev/sensor_real, port=9000.
 */
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define BACKOFF_MS 100

static const char *g_dir      = "/data/interlink";
static const char *g_mount    = "/dev/sensor";
static const char *g_upstream = "/dev/sensor_real";
static int         g_port     = 9000;

typedef struct {
    const char *name;
    char       *argv[8];
    pid_t       pid;
} child_t;

static child_t g_children[2];

static void spawn_child(child_t *c, const char *bin, char *a1, char *a2,
                        char *a3, char *a4)
{
    char path[512];
    int i = 0;

    snprintf(path, sizeof(path), "%s/%s", g_dir, bin);
    c->name = bin;
    c->argv[i++] = (char *)bin;
    if (a1) c->argv[i++] = a1;
    if (a2) c->argv[i++] = a2;
    if (a3) c->argv[i++] = a3;
    if (a4) c->argv[i++] = a4;
    c->argv[i] = NULL;

    if (posix_spawn(&c->pid, path, NULL, NULL, c->argv, environ) != 0) {
        fprintf(stderr, "interlink_sup: spawn %s: %s\n", bin, strerror(errno));
        c->pid = -1;
    } else {
        fprintf(stderr, "interlink_sup: started %s (pid %d)\n", bin, c->pid);
    }
}

static void backoff(void)
{
    struct timespec nap = { .tv_sec = 0, .tv_nsec = BACKOFF_MS * 1000000L };
    nanosleep(&nap, NULL);
}

int main(int argc, char *argv[])
{
    int opt;
    char mount_arg[256], server_mount_arg[256], upstream_arg[256], port_arg[32];
    pid_t dead;
    int status;
    size_t i;

    while ((opt = getopt(argc, argv, "d:m:u:p:")) != -1) {
        switch (opt) {
        case 'd': g_dir = optarg; break;
        case 'm': g_mount = optarg; break;
        case 'u': g_upstream = optarg; break;
        case 'p': g_port = (int)strtol(optarg, NULL, 10); break;
        default:
            fprintf(stderr, "usage: %s [-d dir] [-m mount] [-u upstream] [-p port]\n",
                    argv[0]);
            return EXIT_FAILURE;
        }
    }

    snprintf(mount_arg, sizeof(mount_arg), "-m%s", g_mount);
    snprintf(server_mount_arg, sizeof(server_mount_arg), "-m%s", g_upstream);
    snprintf(upstream_arg, sizeof(upstream_arg), "-u%s", g_upstream);
    snprintf(port_arg, sizeof(port_arg), "-p%d", g_port);

    signal(SIGPIPE, SIG_IGN);

    spawn_child(&g_children[0], "sensor_srv", server_mount_arg, NULL, NULL, NULL);
    spawn_child(&g_children[1], "interlink_proxy",
                mount_arg, upstream_arg, port_arg, NULL);

    for (;;) {
        dead = waitpid(-1, &status, 0);
        if (dead == -1) {
            if (errno == EINTR) continue;
            perror("waitpid");
            return EXIT_FAILURE;
        }
        for (i = 0; i < 2; i++) {
            if (g_children[i].pid == dead) {
                fprintf(stderr, "interlink_sup: %s exited (%s %d), restarting\n",
                        g_children[i].name,
                        WIFSIGNALED(status) ? "signal" : "status",
                        WIFSIGNALED(status) ? WTERMSIG(status) :
                                             WEXITSTATUS(status));
                backoff();
                if (i == 0) {
                    spawn_child(&g_children[0], "sensor_srv",
                                server_mount_arg, NULL, NULL, NULL);
                } else {
                    spawn_child(&g_children[1], "interlink_proxy",
                                mount_arg, upstream_arg, port_arg, NULL);
                }
                break;
            }
        }
    }
}
