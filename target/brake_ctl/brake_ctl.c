/*
 * brake_ctl -- the client under test: a 10 ms control loop.
 *
 * Each cycle it reads one wheel-speed sample, computes a brake command and
 * reports how long the cycle took and whether it overran its period.
 *
 * It is deliberately naive by default: it trusts every reading and waits
 * forever for a reply. Interlink's chaos faults expose both. Use -t and -c to
 * show the fixes.
 *
 *   brake_ctl [-d device] [-p period_ms] [-n cycles] [-v] [-t timeout_ms] [-c]
 */
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/neutrino.h>

#include "sensor_proto.h"
#include "timeutil.h"

/* Maximum plausible acceleration, in mm/s per second (2000 m/s^2). */
#define MAX_ACCEL_MMPS2 UINT64_C(2000000)

typedef struct {
    const char *device;
    uint64_t    period_ns;
    long        cycles;     /* 0 = run until killed */
    int         verbose;
    int         validate;   /* -c */
    int         timeout_ms; /* -t, 0 = no timeout */
} options_t;

typedef struct {
    uint64_t cycles;
    uint64_t misses;        /* cycles that finished after their deadline */
    uint64_t read_errors;
    uint64_t invalid;       /* readings rejected by -c */
    uint64_t worst_ns;      /* longest cycle seen */
    uint64_t total_ns;
} stats_t;

/* The "control law": harder braking at higher speed. Returns 0..100 %. */
static int brake_command_pct(int32_t speed_mmps)
{
    int pct = speed_mmps / 700;
    if (pct < 0)   pct = 0;
    if (pct > 100) pct = 100;
    return pct;
}

static void print_summary(const stats_t *s)
{
    uint64_t avg = s->cycles ? s->total_ns / s->cycles : 0;
    printf("brake_ctl: %" PRIu64 " cycles, %" PRIu64 " deadline misses, "
           "%" PRIu64 " read errors, %" PRIu64 " invalid readings, "
           "avg %" PRIu64 " us, worst %" PRIu64 " us\n",
           s->cycles, s->misses, s->read_errors, s->invalid,
           avg / NS_PER_US, s->worst_ns / NS_PER_US);
}

static int parse_args(int argc, char *argv[], options_t *o)
{
    int opt;

    o->device    = "/dev/sensor";
    o->period_ns = 10 * NS_PER_MS;
    o->cycles    = 0;
    o->verbose   = 0;
    o->validate  = 0;
    o->timeout_ms = 0;

    while ((opt = getopt(argc, argv, "d:p:n:vct:")) != -1) {
        switch (opt) {
        case 'd': o->device = optarg; break;
        case 'p': o->period_ns = strtoull(optarg, NULL, 10) * NS_PER_MS; break;
        case 'n': o->cycles = strtol(optarg, NULL, 10); break;
        case 'v': o->verbose = 1; break;
        case 'c': o->validate = 1; break;
        case 't': o->timeout_ms = (int)strtol(optarg, NULL, 10); break;
        default:
            fprintf(stderr,
                    "usage: %s [-d device] [-p period_ms] [-n cycles] [-v] "
                    "[-t timeout_ms] [-c]\n", argv[0]);
            return -1;
        }
    }
    if (o->period_ns == 0) {
        fprintf(stderr, "period must be at least 1 ms\n");
        return -1;
    }
    if (o->timeout_ms < 0) {
        fprintf(stderr, "timeout must be non-negative\n");
        return -1;
    }
    return 0;
}

/* -c: magic, range, status bit and rate-of-change all have to make sense. */
static int reading_valid(const sensor_reading_t *r, int have_last,
                         int32_t last_speed, uint64_t period_ns,
                         char *why, size_t why_len)
{
    if (r->magic != SENSOR_MAGIC) {
        snprintf(why, why_len, "bad magic 0x%08" PRIx32, r->magic);
        return 0;
    }
    if (r->speed_mmps < SENSOR_SPEED_MIN_MMPS ||
        r->speed_mmps > SENSOR_SPEED_MAX_MMPS) {
        snprintf(why, why_len, "speed %" PRId32 " out of range", r->speed_mmps);
        return 0;
    }
    if (!(r->status & SENSOR_STATUS_OK)) {
        snprintf(why, why_len, "status 0x%08" PRIx32 " not OK", r->status);
        return 0;
    }
    if (have_last) {
        int64_t delta = (int64_t)r->speed_mmps - (int64_t)last_speed;
        uint64_t max_delta = MAX_ACCEL_MMPS2 * period_ns / NS_PER_SEC;
        if (max_delta == 0) max_delta = 1;
        if (delta < 0) delta = -delta;
        if ((uint64_t)delta > max_delta) {
            snprintf(why, why_len, "rate of change %" PRId64 " mm/s", delta);
            return 0;
        }
    }
    why[0] = '\0';
    return 1;
}

int main(int argc, char *argv[])
{
    options_t opt;
    stats_t   stats = {0};
    int32_t   last_speed = 0;
    int       have_last = 0;

    if (parse_args(argc, argv, &opt) != 0) {
        return EXIT_FAILURE;
    }

    int fd = open(opt.device, O_RDONLY);
    if (fd == -1) {
        fprintf(stderr, "open %s: %s\n", opt.device, strerror(errno));
        return EXIT_FAILURE;
    }

    /*
     * `next` is the absolute time the current cycle is released. We always
     * advance it by exactly one period and sleep until it, so a slow cycle
     * does not push every later cycle back (no drift).
     */
    uint64_t next = now_ns();

    while (opt.cycles == 0 || stats.cycles < (uint64_t)opt.cycles) {
        uint64_t start = now_ns();
        sensor_reading_t r;
        ssize_t n;
        char why[96] = "";

        if (opt.timeout_ms > 0) {
            uint64_t tmo_ns = (uint64_t)opt.timeout_ms * NS_PER_MS;
            TimerTimeout(CLOCK_MONOTONIC,
                         _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                         NULL, &tmo_ns, NULL);
        }

        n = read(fd, &r, sizeof(r));
        /* The kernel clears the timeout when read() makes its kernel call. */

        if (n != (ssize_t)sizeof(r)) {
            stats.read_errors++;
            stats.cycles++;
            if (opt.verbose) {
                fprintf(stderr, "cycle %" PRIu64 ": read: %s\n",
                        stats.cycles, strerror(errno));
            }
        } else {
            int good = 1;
            if (opt.validate) {
                good = reading_valid(&r, have_last, last_speed,
                                     opt.period_ns, why, sizeof(why));
                if (!good) stats.invalid++;
            }
            if (good) {
                last_speed = (int32_t)r.speed_mmps;
                have_last = 1;
            }
            stats.cycles++;

            if (opt.verbose) {
                uint64_t elapsed = now_ns() - start;
                int pct = good ? brake_command_pct(r.speed_mmps) : 0;
                printf("seq=%" PRIu32 " speed=%.2f m/s brake=%d%% "
                       "took=%" PRIu64 " us%s%s%s\n",
                       r.seq, (double)r.speed_mmps / 1000.0, pct,
                       elapsed / NS_PER_US,
                       good ? "" : " REJECTED(",
                       good ? "" : why,
                       good ? "" : ")");
            }
        }

        uint64_t end = now_ns();
        uint64_t took = end - start;
        stats.total_ns += took;
        if (took > stats.worst_ns) stats.worst_ns = took;
        if (end > next + opt.period_ns) stats.misses++;

        /* Skip periods already missed rather than firing catch-up cycles. */
        next += opt.period_ns;
        uint64_t now = now_ns();
        while (next <= now) {
            next += opt.period_ns;
        }
        struct timespec wake = ns_to_timespec(next);
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &wake, NULL);
    }

    print_summary(&stats);
    close(fd);
    return EXIT_SUCCESS;
}
