/*
 * interlink_proxy -- transparent read() proxy with injectable faults.
 *
 * Mounts at /dev/sensor (default) and forwards every read() to an upstream
 * resource manager (/dev/sensor_real). The dispatch thread never touches the
 * network: it pushes preformatted NDJSON event lines into a ring, which the
 * low-priority net thread drains to one collector on TCP port 9000.
 *
 * Run as root:
 *   interlink_proxy [-m /dev/sensor] [-u /dev/sensor_real] [-p 9000]
 *
 * Commands (one plain-text line each, from the collector):
 *   delay <ms> [count]            count 0/absent = until cleared
 *   drop [count]
 *   corrupt <offset> <hexbytes> [count]
 *   clear
 *   kill
 */
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>

#include "timeutil.h"

#define RING_SLOTS      1024
#define EVENT_LINE_MAX  512
#define MAX_PARKED      64
#define MAX_FAULT_BYTES 16
#define MAX_CLIENTS     64
#define MAX_REPLY_BYTES 256
#define NET_BUF_MAX     (RING_SLOTS * EVENT_LINE_MAX)

/* left: -1 = until cleared, 0 = inactive, >0 = remaining applications */
typedef struct {
    int            delay_ms;
    int            delay_left;
    int            drop_left;
    int            corrupt_off;
    size_t         corrupt_len;
    unsigned char  corrupt_bytes[MAX_FAULT_BYTES];
    int            corrupt_left;
} faults_t;

typedef struct {
    char line[EVENT_LINE_MAX];
} event_t;

typedef struct {
    int     used;
    rcvid_t rcvid;
} parked_t;

typedef struct {
    int      used;
    uint32_t pid;
    uint64_t last_ns;
} client_t;

static event_t   g_ring[RING_SLOTS];
static unsigned  g_head, g_count, g_next_id, g_lost;
static pthread_mutex_t g_ring_mu = PTHREAD_MUTEX_INITIALIZER;

static faults_t  g_faults;
static pthread_mutex_t g_faults_mu = PTHREAD_MUTEX_INITIALIZER;

static parked_t  g_parked[MAX_PARKED];
static pthread_mutex_t g_parked_mu = PTHREAD_MUTEX_INITIALIZER;

static client_t  g_clients[MAX_CLIENTS];
static pthread_mutex_t g_clients_mu = PTHREAD_MUTEX_INITIALIZER;

static int       g_up_fd = -1;
static int       g_up_was_down = 1;
static pthread_mutex_t g_up_mu = PTHREAD_MUTEX_INITIALIZER;

static const char *g_mount    = "/dev/sensor";
static const char *g_upstream = "/dev/sensor_real";
static int         g_port     = 9000;

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t      io_funcs;
static iofunc_attr_t          attr;

/* ------------------------------------------------------------------ events */

static void emit_line(const char *fmt, ...)
{
    char line[EVENT_LINE_MAX];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof(line), fmt, ap);
    va_end(ap);

    pthread_mutex_lock(&g_ring_mu);
    if (g_count == RING_SLOTS) {
        g_lost++;
    } else {
        snprintf(g_ring[(g_head + g_count) % RING_SLOTS].line,
                 EVENT_LINE_MAX, "%s", line);
        g_count++;
    }
    pthread_mutex_unlock(&g_ring_mu);
}

static void emit_msg(uint64_t ts_ns, uint32_t pid, size_t n,
                     uint64_t up_us, uint64_t lat_us, uint64_t gap_us,
                     const char *st, const char *fault,
                     const unsigned char *data)
{
    char hex[MAX_REPLY_BYTES * 2 + 1];
    static const char digits[] = "0123456789abcdef";
    size_t i, j = 0;

    for (i = 0; i < n && j + 2 < sizeof(hex); i++) {
        hex[j++] = digits[data[i] >> 4];
        hex[j++] = digits[data[i] & 0x0f];
    }
    hex[j] = '\0';

    char fault_json[64];
    if (fault != NULL) {
        snprintf(fault_json, sizeof(fault_json), "\"%s\"", fault);
    } else {
        snprintf(fault_json, sizeof(fault_json), "null");
    }

    pthread_mutex_lock(&g_ring_mu);
    unsigned id = ++g_next_id;
    unsigned lost = g_lost;
    g_lost = 0;
    pthread_mutex_unlock(&g_ring_mu);

    emit_line("{\"t\":\"msg\",\"id\":%u,\"ts_ns\":%" PRIu64
              ",\"pid\":%" PRIu32 ",\"n\":%zu,\"up_us\":%" PRIu64
              ",\"lat_us\":%" PRIu64 ",\"gap_us\":%" PRIu64
              ",\"st\":\"%s\",\"fault\":%s,\"lost\":%u,\"data\":\"%s\"}",
              id, ts_ns, pid, n, up_us, lat_us, gap_us, st,
              fault_json, lost, hex);
}

static void emit_srv(const char *state)
{
    emit_line("{\"t\":\"srv\",\"state\":\"%s\"}", state);
}

static void emit_ack(const char *cmd, int ok)
{
    char safe[256];
    size_t i;
    for (i = 0; cmd[i] && i + 1 < sizeof(safe); i++) {
        safe[i] = (cmd[i] == '"' || cmd[i] == '\\') ? ' ' : cmd[i];
    }
    safe[i] = '\0';
    emit_line("{\"t\":\"ack\",\"cmd\":\"%s\",\"ok\":%s}",
              safe, ok ? "true" : "false");
}

/* ------------------------------------------------------------------ faults */

static void faults_apply(unsigned char *buf, size_t n,
                         const char **label, int *delay_ms)
{
    *label = NULL;
    *delay_ms = 0;

    pthread_mutex_lock(&g_faults_mu);
    if (g_faults.corrupt_left != 0 && g_faults.corrupt_len > 0) {
        size_t i;
        for (i = 0; i < g_faults.corrupt_len &&
                     (size_t)g_faults.corrupt_off + i < n; i++) {
            buf[g_faults.corrupt_off + i] = g_faults.corrupt_bytes[i];
        }
        *label = "corrupt";
        if (g_faults.corrupt_left > 0) g_faults.corrupt_left--;
    }
    if (g_faults.delay_left != 0) {
        *delay_ms = g_faults.delay_ms;
        *label = "delay";
        if (g_faults.delay_left > 0) g_faults.delay_left--;
    }
    if (g_faults.drop_left != 0) {
        *label = "drop";
        if (g_faults.drop_left > 0) g_faults.drop_left--;
    }
    pthread_mutex_unlock(&g_faults_mu);
}

static void faults_clear(void)
{
    pthread_mutex_lock(&g_faults_mu);
    memset(&g_faults, 0, sizeof(g_faults));
    pthread_mutex_unlock(&g_faults_mu);
}

/* ------------------------------------------------------------------ parked */

static int parked_add(rcvid_t rcvid)
{
    int i;
    pthread_mutex_lock(&g_parked_mu);
    for (i = 0; i < MAX_PARKED; i++) {
        if (!g_parked[i].used) {
            g_parked[i].used = 1;
            g_parked[i].rcvid = rcvid;
            pthread_mutex_unlock(&g_parked_mu);
            return 1;
        }
    }
    pthread_mutex_unlock(&g_parked_mu);
    return 0;
}

static int parked_remove(rcvid_t rcvid)
{
    int i, found = 0;
    pthread_mutex_lock(&g_parked_mu);
    for (i = 0; i < MAX_PARKED; i++) {
        if (g_parked[i].used && g_parked[i].rcvid == rcvid) {
            g_parked[i].used = 0;
            found = 1;
            break;
        }
    }
    pthread_mutex_unlock(&g_parked_mu);
    return found;
}

static void parked_release_all(int error)
{
    rcvid_t ids[MAX_PARKED];
    int n = 0, i;

    pthread_mutex_lock(&g_parked_mu);
    for (i = 0; i < MAX_PARKED; i++) {
        if (g_parked[i].used) {
            ids[n++] = g_parked[i].rcvid;
            g_parked[i].used = 0;
        }
    }
    pthread_mutex_unlock(&g_parked_mu);

    for (i = 0; i < n; i++) {
        MsgError(ids[i], error);
    }
}

/* ---------------------------------------------------------------- upstream */

static void upstream_mark_down(void)
{
    int emit = 0;
    pthread_mutex_lock(&g_up_mu);
    if (g_up_fd >= 0) {
        close(g_up_fd);
        g_up_fd = -1;
    }
    if (!g_up_was_down) {
        g_up_was_down = 1;
        emit = 1;
    }
    pthread_mutex_unlock(&g_up_mu);
    if (emit) emit_srv("down");
}

static void upstream_try_reopen(void)
{
    pthread_mutex_lock(&g_up_mu);
    if (g_up_fd >= 0) {
        pthread_mutex_unlock(&g_up_mu);
        return;
    }
    pthread_mutex_unlock(&g_up_mu);

    int fd = open(g_upstream, O_RDONLY);
    if (fd == -1) return;

    pthread_mutex_lock(&g_up_mu);
    if (g_up_fd < 0) {
        g_up_fd = fd;
        g_up_was_down = 0;
        fd = -1;
    }
    pthread_mutex_unlock(&g_up_mu);
    if (fd >= 0) close(fd);
    else emit_srv("up");
}

/* ---------------------------------------------------------------- io_read */

static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    static unsigned char buf[MAX_REPLY_BYTES];
    uint64_t t0 = now_ns();
    uint64_t t1, t2, t3;
    uint32_t pid = (uint32_t)ctp->info.pid;
    size_t want = (size_t)msg->i.nbytes;
    ssize_t nread;
    int status;
    const char *fault = NULL;
    int delay_ms = 0;
    uint64_t gap_us = 0;
    int i, slot = -1;

    if ((status = iofunc_read_verify(ctp, msg, ocb, NULL)) != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }
    if (want == 0 || want > sizeof(buf)) want = sizeof(buf);

    /* Gap since this client's previous request. */
    pthread_mutex_lock(&g_clients_mu);
    for (i = 0; i < MAX_CLIENTS; i++) {
        if (g_clients[i].used && g_clients[i].pid == pid) {
            slot = i;
            gap_us = (t0 - g_clients[i].last_ns) / NS_PER_US;
            break;
        }
    }
    if (slot < 0) {
        for (i = 0; i < MAX_CLIENTS; i++) {
            if (!g_clients[i].used) {
                slot = i;
                g_clients[i].used = 1;
                g_clients[i].pid = pid;
                break;
            }
        }
    }
    if (slot >= 0) g_clients[slot].last_ns = t0;
    pthread_mutex_unlock(&g_clients_mu);

    pthread_mutex_lock(&g_up_mu);
    if (g_up_fd < 0) {
        pthread_mutex_unlock(&g_up_mu);
        upstream_mark_down();
        t3 = now_ns();
        emit_msg(t0, pid, 0, 0, (t3 - t0) / NS_PER_US, gap_us,
                 "err", "upstream", NULL);
        return EIO;
    }
    t1 = now_ns();
    nread = read(g_up_fd, buf, want);
    t2 = now_ns();
    pthread_mutex_unlock(&g_up_mu);

    if (nread <= 0) {
        upstream_mark_down();
        t3 = now_ns();
        emit_msg(t0, pid, 0, t2 > t1 ? (t2 - t1) / NS_PER_US : 0,
                 (t3 - t0) / NS_PER_US, gap_us, "err", "upstream", NULL);
        return EIO;
    }

    faults_apply(buf, (size_t)nread, &fault, &delay_ms);
    if (delay_ms > 0) {
        struct timespec nap = { .tv_sec = delay_ms / 1000,
                                .tv_nsec = (long)(delay_ms % 1000) * 1000000L };
        while (nanosleep(&nap, &nap) == -1 && errno == EINTR) { /* retry */ }
    }

    t3 = now_ns();

    if (fault != NULL && strcmp(fault, "drop") == 0) {
        /* Park the client: a lost reply really does leave it REPLY-blocked. */
        if (!parked_add(ctp->rcvid)) {
            int err = EBUSY;
            MsgError(ctp->rcvid, err);
            emit_msg(t0, pid, (size_t)nread, (t2 - t1) / NS_PER_US,
                     (t3 - t0) / NS_PER_US, gap_us, "err", "drop-full", buf);
            return _RESMGR_NOREPLY;
        }
        emit_msg(t0, pid, (size_t)nread, (t2 - t1) / NS_PER_US,
                 (t3 - t0) / NS_PER_US, gap_us, "dropped", fault, buf);
        return _RESMGR_NOREPLY;
    }

    emit_msg(t0, pid, (size_t)nread, (t2 - t1) / NS_PER_US,
             (t3 - t0) / NS_PER_US, gap_us, "ok", fault, buf);

    _IO_SET_READ_NBYTES(ctp, (int)nread);
    SETIOV(ctp->iov, buf, (size_t)nread);
    return _RESMGR_NPARTS(1);
}

static int io_unblock(resmgr_context_t *ctp, io_pulse_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_unblock_default(ctp, msg, ocb);
    struct _msg_info info;

    if (status != _RESMGR_DEFAULT) return status;
    if (MsgInfo(ctp->rcvid, &info) == -1 ||
        !(info.flags & _NTO_MI_UNBLOCK_REQ)) {
        return _RESMGR_NOREPLY;
    }
    if (parked_remove(ctp->rcvid)) {
        MsgError(ctp->rcvid, EINTR);
    }
    return _RESMGR_NOREPLY;
}

/* ------------------------------------------------------------- net thread */

static int hex_digit(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int parse_hex_bytes(const char *s, unsigned char *out,
                           size_t max, size_t *len)
{
    size_t n = 0;
    while (*s && n < max) {
        int hi = hex_digit(s[0]);
        int lo = s[1] ? hex_digit(s[1]) : -1;
        if (hi < 0 || lo < 0) return -1;
        out[n++] = (unsigned char)((hi << 4) | lo);
        s += 2;
    }
    if (*s) return -1;
    *len = n;
    return 0;
}

static void process_command(const char *raw, int cli)
{
    char cmd[256];
    char word[32];
    int ms, count, off, ok = 0;
    size_t len = strlen(raw);
    unsigned char bytes[MAX_FAULT_BYTES];
    size_t nbytes = 0;
    char hexstr[MAX_FAULT_BYTES * 2 + 1];

    if (len && raw[len - 1] == '\r') len--;
    snprintf(cmd, sizeof(cmd), "%.*s", (int)len, raw);
    if (cmd[0] == '\0') return;

    if (sscanf(cmd, "%31s", word) != 1) return;

    if (strcmp(word, "delay") == 0) {
        if (sscanf(cmd, "delay %d %d", &ms, &count) == 2 ||
            sscanf(cmd, "delay %d", &ms) == 1) {
            pthread_mutex_lock(&g_faults_mu);
            g_faults.delay_ms = ms;
            g_faults.delay_left = (count <= 0) ? -1 : count;
            pthread_mutex_unlock(&g_faults_mu);
            ok = 1;
        }
    } else if (strcmp(word, "drop") == 0) {
        if (sscanf(cmd, "drop %d", &count) == 1) count = (count <= 0) ? -1 : count;
        else if (strcmp(cmd, "drop") == 0) count = -1;
        else count = 0;
        if (count != 0) {
            pthread_mutex_lock(&g_faults_mu);
            g_faults.drop_left = count;
            pthread_mutex_unlock(&g_faults_mu);
            ok = 1;
        }
    } else if (strcmp(word, "corrupt") == 0) {
        if (sscanf(cmd, "corrupt %d %16s %d", &off, hexstr, &count) == 3 ||
            sscanf(cmd, "corrupt %d %16s", &off, hexstr) == 2) {
            if (parse_hex_bytes(hexstr, bytes, sizeof(bytes), &nbytes) == 0) {
                pthread_mutex_lock(&g_faults_mu);
                g_faults.corrupt_off = off;
                g_faults.corrupt_len = nbytes;
                memcpy(g_faults.corrupt_bytes, bytes, nbytes);
                g_faults.corrupt_left = (count <= 0) ? -1 : count;
                pthread_mutex_unlock(&g_faults_mu);
                ok = 1;
            }
        }
    } else if (strcmp(word, "clear") == 0) {
        faults_clear();
        parked_release_all(EIO);
        ok = 1;
    } else if (strcmp(word, "kill") == 0) {
        struct _server_info info;
        pthread_mutex_lock(&g_up_mu);
        int fd = g_up_fd;
        pthread_mutex_unlock(&g_up_mu);
        if (fd >= 0 && ConnectServerInfo(0, fd, &info) != -1 &&
            kill(info.pid, SIGKILL) == 0) {
            ok = 1;
        }
    }

    (void)cli;
    emit_ack(cmd, ok);
}

static int write_all(int fd, const char *buf, size_t len)
{
    size_t off = 0;
    while (off < len) {
        ssize_t w = send(fd, buf + off, len - off, 0);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            return -1;
        }
        off += (size_t)w;
    }
    return 0;
}

static size_t ring_drain(char *out, size_t outsz)
{
    size_t used = 0;
    pthread_mutex_lock(&g_ring_mu);
    while (g_count > 0) {
        event_t *ev = &g_ring[g_head];
        size_t n = strlen(ev->line);
        if (used + n + 1 > outsz) break;
        memcpy(out + used, ev->line, n);
        out[used + n] = '\n';
        used += n + 1;
        g_head = (g_head + 1) % RING_SLOTS;
        g_count--;
    }
    pthread_mutex_unlock(&g_ring_mu);
    return used;
}

static void *net_thread(void *arg)
{
    int listen_fd, cli;
    struct sockaddr_in addr;
    int one = 1;

    (void)arg;
    listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (listen_fd == -1) {
        perror("socket");
        return NULL;
    }
    setsockopt(listen_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)g_port);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) == -1) {
        perror("bind");
        close(listen_fd);
        return NULL;
    }
    listen(listen_fd, 1);
    fprintf(stderr, "interlink_proxy: listening on TCP %d\n", g_port);

    for (;;) {
        char out[NET_BUF_MAX];
        char in[4096];
        char pending[4096];
        size_t pending_len = 0;
        uint64_t last_retry = 0;

        cli = accept(listen_fd, NULL, NULL);
        if (cli == -1) {
            if (errno == EINTR) continue;
            perror("accept");
            continue;
        }
        fprintf(stderr, "interlink_proxy: collector connected\n");

        char hello[EVENT_LINE_MAX];
        int hn = snprintf(hello, sizeof(hello),
                          "{\"t\":\"hello\",\"v\":1,\"mount\":\"%s\","
                          "\"upstream\":\"%s\"}\n", g_mount, g_upstream);
        if (hn > 0) write_all(cli, hello, (size_t)hn);

        for (;;) {
            size_t nout = ring_drain(out, sizeof(out));
            if (nout > 0 && write_all(cli, out, nout) == -1) break;

            struct pollfd pfd = { .fd = cli, .events = POLLIN };
            int pr = poll(&pfd, 1, 20);
            if (pr < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (pr > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR))) {
                ssize_t r = recv(cli, in, sizeof(in), 0);
                if (r <= 0) break;
                size_t i;
                for (i = 0; i < (size_t)r; i++) {
                    char c = in[i];
                    if (c == '\n') {
                        pending[pending_len] = '\0';
                        process_command(pending, cli);
                        pending_len = 0;
                    } else if (pending_len + 1 < sizeof(pending)) {
                        pending[pending_len++] = c;
                    }
                }
            }

            uint64_t now = now_ns();
            if (now - last_retry > 50 * NS_PER_MS) {
                upstream_try_reopen();
                last_retry = now;
            }
        }
        close(cli);
        fprintf(stderr, "interlink_proxy: collector disconnected\n");
    }
}

/* -------------------------------------------------------------------- main */

int main(int argc, char *argv[])
{
    int opt;
    pthread_t tid;

    while ((opt = getopt(argc, argv, "m:u:p:")) != -1) {
        switch (opt) {
        case 'm': g_mount = optarg; break;
        case 'u': g_upstream = optarg; break;
        case 'p': g_port = (int)strtol(optarg, NULL, 10); break;
        default:
            fprintf(stderr, "usage: %s [-m mount] [-u upstream] [-p port]\n",
                    argv[0]);
            return EXIT_FAILURE;
        }
    }

    signal(SIGPIPE, SIG_IGN);

    g_up_fd = open(g_upstream, O_RDONLY);
    if (g_up_fd < 0) {
        fprintf(stderr, "interlink_proxy: warning: cannot open %s: %s "
                        "(net thread will retry)\n", g_upstream, strerror(errno));
        g_up_was_down = 1;
    } else {
        g_up_was_down = 0;
    }

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs,
                     _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;
    io_funcs.unblock = io_unblock;

    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    resmgr_attr_t resmgr_attr;
    memset(&resmgr_attr, 0, sizeof(resmgr_attr));
    resmgr_attr.nparts_max   = 1;
    resmgr_attr.msg_max_size = 2048;

    if (resmgr_attach(dpp, &resmgr_attr, g_mount, _FTYPE_ANY, 0,
                      &connect_funcs, &io_funcs, &attr) == -1) {
        perror("resmgr_attach (are you root?)");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    if (pthread_create(&tid, NULL, net_thread, NULL) != 0) {
        perror("pthread_create");
        return EXIT_FAILURE;
    }

    fprintf(stderr, "interlink_proxy: %s -> %s (tcp %d, pid %d)\n",
            g_mount, g_upstream, g_port, getpid());

    for (;;) {
        if ((ctp = dispatch_block(ctp)) == NULL) {
            perror("dispatch_block");
            return EXIT_FAILURE;
        }
        dispatch_handler(ctp);
    }
}
