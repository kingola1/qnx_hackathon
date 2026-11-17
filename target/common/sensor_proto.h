/*
 * sensor_proto.h -- the bytes one read() of the wheel-speed sensor returns.
 *
 * Shared by sensor_srv (fills it in) and brake_ctl (decodes it).
 * interlink_proxy must NOT include this: it forwards opaque bytes.
 * The host-side copy of this layout is host/collector/schemas/sensor.json.
 */
#ifndef SENSOR_PROTO_H
#define SENSOR_PROTO_H

#include <stdint.h>

#define SENSOR_MAGIC          0x534E5352u   /* "SNSR" */
#define SENSOR_STATUS_OK      0x1u
#define SENSOR_SPEED_MIN_MMPS 0
#define SENSOR_SPEED_MAX_MMPS 70000         /* 252 km/h */

typedef struct {
    uint32_t magic;       /* offset  0: SENSOR_MAGIC */
    uint32_t seq;         /* offset  4: increments per reading */
    uint64_t ts_ns;       /* offset  8: CLOCK_MONOTONIC when sampled */
    int32_t  speed_mmps;  /* offset 16: wheel speed in mm/s */
    uint32_t status;      /* offset 20: SENSOR_STATUS_* bits */
} sensor_reading_t;

_Static_assert(sizeof(sensor_reading_t) == 24, "wire format is 24 bytes");

#endif
