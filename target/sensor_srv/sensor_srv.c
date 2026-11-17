/*
 * sensor_srv -- simulated wheel-speed sensor.
 *
 * A single-threaded resource manager registered at /dev/sensor_real.
 * Every read() returns one sensor_reading_t (see common/sensor_proto.h).
 *
 * The resource manager plumbing below is QNX's standard skeleton and is
 * complete. Your job is io_read(): search for "TODO".
 *
 * Run as root:  sensor_srv [-m /dev/sensor_real]
 */
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>

#include "sensor_proto.h"
#include "timeutil.h"

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t      io_funcs;
static iofunc_attr_t          attr;

static uint32_t g_seq;   /* next sequence number */

/*
 * Simulated speed: a slow sine wave around 20 m/s, so the UI has something
 * that visibly moves. Returns mm/s.
 */
static int32_t simulate_speed_mmps(uint64_t t_ns)
{
    double t = (double)t_ns / (double)NS_PER_SEC;
    return (int32_t)(20000.0 + 5000.0 * sin(t * 0.5));
}

/*
 * io_read -- called once for every read() a client makes on our device.
 *
 *   ctp  the request's context; ctp->rcvid identifies the blocked client
 *   msg  the read request;      msg->i.nbytes is how much the client asked for
 *   ocb  per-open state (unused: every read gets a fresh reading)
 *
 * Return value tells the resmgr library how to reply:
 *   an errno (EINVAL, ...)  -> reply to the client with that error
 *   _RESMGR_NPARTS(1)       -> reply with the 1 iov set up in ctp->iov
 */
static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    /* static: the reply is sent after we return, so this must outlive the call. */
    static sensor_reading_t reading;
    int status;

    /* Checks the client opened the device for reading. Leave as is. */
    if ((status = iofunc_read_verify(ctp, msg, ocb, NULL)) != EOK) {
        return status;
    }
    /* We do not support pread()/readcond() style extended reads. */
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    /* A client must have room for a whole reading. */
    if (msg->i.nbytes < (int)sizeof(reading)) {
        return EINVAL;
    }

    /* One timestamp per reading: the speed is simulated at exactly that time. */
    uint64_t ts = now_ns();
    reading.magic      = SENSOR_MAGIC;
    reading.seq        = g_seq++;
    reading.ts_ns      = ts;
    reading.speed_mmps = simulate_speed_mmps(ts);
    reading.status     = SENSOR_STATUS_OK;

    _IO_SET_READ_NBYTES(ctp, sizeof(reading));
    SETIOV(ctp->iov, &reading, sizeof(reading));
    return _RESMGR_NPARTS(1);
}

int main(int argc, char *argv[])
{
    const char *mount = "/dev/sensor_real";
    int opt;

    while ((opt = getopt(argc, argv, "m:")) != -1) {
        switch (opt) {
        case 'm': mount = optarg; break;
        default:
            fprintf(stderr, "usage: %s [-m mountpoint]\n", argv[0]);
            return EXIT_FAILURE;
        }
    }

    /* 1. A dispatch handle: owns the channel clients will send messages to. */
    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    /* 2. Start from the default POSIX handlers, then override read. */
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs,
                     _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;

    /* 3. Device attributes: a character device, rw for everyone. */
    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    /* 4. Claim the pathname. From here on, open("/dev/sensor_real") reaches us. */
    resmgr_attr_t resmgr_attr;
    memset(&resmgr_attr, 0, sizeof(resmgr_attr));
    resmgr_attr.nparts_max   = 1;
    resmgr_attr.msg_max_size = 2048;

    if (resmgr_attach(dpp, &resmgr_attr, mount, _FTYPE_ANY, 0,
                      &connect_funcs, &io_funcs, &attr) == -1) {
        perror("resmgr_attach (are you root?)");
        return EXIT_FAILURE;
    }

    /* 5. Receive loop: block for a message, hand it to the right handler. */
    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    printf("sensor_srv: serving %s (pid %d)\n", mount, getpid());

    for (;;) {
        if ((ctp = dispatch_block(ctp)) == NULL) {
            perror("dispatch_block");
            return EXIT_FAILURE;
        }
        dispatch_handler(ctp);
    }
}
