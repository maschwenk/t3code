// Environment lookups and resource usage for the threadUsage command on Darwin.
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdint.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/sysctl.h>

size_t t3_args_max(void) {
    int mib[] = {CTL_KERN, KERN_ARGMAX};
    int value = 0;
    size_t len = sizeof(value);
    if (sysctl(mib, 2, &value, &len, NULL, 0) != 0 || value <= 0) return 0;
    return (size_t)value;
}

// KERN_PROCARGS2 is argc, the exec path, NUL padding, argv, then the environment
// strings. Size the buffer to kern.argmax, as ps does.
// Returns the value's length (setting *value_offset), 0 when absent, -1 when unreadable.
long t3_process_env_value(int pid, const char *assignment, char *buffer, size_t capacity,
                          size_t *value_offset) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t len = capacity;
    if (sysctl(mib, 3, buffer, &len, NULL, 0) != 0 || len < sizeof(int)) return -1;
    int argc = 0;
    memcpy(&argc, buffer, sizeof(argc));
    const char *cursor = buffer + sizeof(argc);
    const char *end = buffer + len;
    const char *nul = memchr(cursor, '\0', (size_t)(end - cursor));
    if (!nul) return 0;
    cursor = nul;
    while (cursor < end && *cursor == '\0') cursor++;
    for (int i = 0; i < argc && cursor < end; i++) {
        nul = memchr(cursor, '\0', (size_t)(end - cursor));
        if (!nul) return 0;
        cursor = nul + 1;
    }
    size_t assignment_len = strlen(assignment);
    while (cursor < end) {
        nul = memchr(cursor, '\0', (size_t)(end - cursor));
        size_t entry_len = nul ? (size_t)(nul - cursor) : (size_t)(end - cursor);
        if (entry_len >= assignment_len && memcmp(cursor, assignment, assignment_len) == 0) {
            *value_offset = (size_t)(cursor - buffer) + assignment_len;
            return (long)(entry_len - assignment_len);
        }
        if (!nul) break;
        cursor = nul + 1;
    }
    return 0;
}

// argv[0] from the same KERN_PROCARGS2 layout. Returns its length (setting *value_offset),
// 0 when absent, -1 when unreadable.
long t3_process_argv0(int pid, char *buffer, size_t capacity, size_t *value_offset) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t len = capacity;
    if (sysctl(mib, 3, buffer, &len, NULL, 0) != 0 || len < sizeof(int)) return -1;
    int argc = 0;
    memcpy(&argc, buffer, sizeof(argc));
    if (argc < 1) return 0;
    const char *cursor = buffer + sizeof(argc);
    const char *end = buffer + len;
    const char *nul = memchr(cursor, '\0', (size_t)(end - cursor));
    if (!nul) return 0;
    cursor = nul;
    while (cursor < end && *cursor == '\0') cursor++;
    if (cursor >= end) return 0;
    nul = memchr(cursor, '\0', (size_t)(end - cursor));
    *value_offset = (size_t)(cursor - buffer);
    return (long)(nul ? (size_t)(nul - cursor) : (size_t)(end - cursor));
}

struct t3_process_usage {
    uint64_t cpu_time_ns;
    uint64_t child_cpu_time_ns;
    uint64_t footprint_bytes;
};

static uint64_t mach_ticks_to_ns(uint64_t ticks, mach_timebase_info_data_t timebase) {
    return ticks / timebase.denom * timebase.numer +
           ticks % timebase.denom * timebase.numer / timebase.denom;
}

// rusage_info times are mach absolute time units, not nanoseconds, on Apple silicon.
// ri_phys_footprint is what Activity Monitor and top report as memory: unlike RSS it
// counts compressed and swapped pages.
int t3_process_usage(int pid, struct t3_process_usage *out) {
    struct rusage_info_v4 info;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&info) != 0) return -1;
    mach_timebase_info_data_t timebase;
    if (mach_timebase_info(&timebase) != KERN_SUCCESS || timebase.denom == 0) return -1;
    out->cpu_time_ns = mach_ticks_to_ns(info.ri_user_time + info.ri_system_time, timebase);
    out->child_cpu_time_ns =
        mach_ticks_to_ns(info.ri_child_user_time + info.ri_child_system_time, timebase);
    out->footprint_bytes = info.ri_phys_footprint;
    return 0;
}
