/*
 * Runs a command with hard resource limits and without network access.
 * Usage: sandbox <memory-mb> <cpu-seconds> <command> [args...]
 *
 * The caller must already have dropped to an unprivileged uid. If any
 * protection cannot be applied, the command is not run.
 */
#include <errno.h>
#include <seccomp.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <unistd.h>

#define SETUP_FAILED 126

static void fail(const char *what) {
    fprintf(stderr, "sandbox: %s failed\n", what);
    exit(SETUP_FAILED);
}

static void limit(int resource, rlim_t value) {
    struct rlimit rl = {value, value};
    if (setrlimit(resource, &rl) != 0) fail("setrlimit");
}

int main(int argc, char **argv) {
    if (argc < 4) fail("usage");
    if (getuid() == 0 || geteuid() == 0) fail("unprivileged user check");

    rlim_t memory = (rlim_t)strtoul(argv[1], NULL, 10) * 1024 * 1024;
    rlim_t cpu = (rlim_t)strtoul(argv[2], NULL, 10);
    if (memory == 0 || cpu == 0) fail("limit parsing");

    limit(RLIMIT_AS, memory);
    limit(RLIMIT_CPU, cpu);
    limit(RLIMIT_FSIZE, 16 * 1024 * 1024);
    limit(RLIMIT_NPROC, 32);
    limit(RLIMIT_NOFILE, 64);
    limit(RLIMIT_CORE, 0);

    const int denied[] = {
        SCMP_SYS(socket),          SCMP_SYS(connect),
        SCMP_SYS(ptrace),          SCMP_SYS(process_vm_readv),
        SCMP_SYS(process_vm_writev), SCMP_SYS(io_uring_setup),
        SCMP_SYS(bpf),             SCMP_SYS(perf_event_open),
        SCMP_SYS(userfaultfd),     SCMP_SYS(keyctl),
        SCMP_SYS(add_key),         SCMP_SYS(request_key),
        SCMP_SYS(mount),           SCMP_SYS(unshare),
        SCMP_SYS(setns),
    };

    scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ALLOW);
    if (ctx == NULL) fail("seccomp_init");
    for (size_t i = 0; i < sizeof(denied) / sizeof(denied[0]); i++) {
        if (seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), denied[i], 0) != 0)
            fail("seccomp_rule_add");
    }
    /* seccomp_load also sets no_new_privs, so setuid binaries gain nothing. */
    if (seccomp_load(ctx) != 0) fail("seccomp_load");
    seccomp_release(ctx);

    execvp(argv[3], &argv[3]);
    fail("exec");
}
