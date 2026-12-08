/*
 * portable-launcher.c — self-extracting launcher for the code-agent portable build.
 *
 * The final artifact is:  [this launcher ELF][zlib payload][24-byte trailer]
 *
 * The payload is a flat container of files (node runtime + agent-cli.js +
 * config.template.yaml). On first run the launcher inflates them into a cache
 * directory and then exec()s the embedded Node.js runtime on the embedded
 * bundle. Subsequent runs reuse the cache, so startup is close to native.
 *
 * Why a C launcher instead of the shell one (scripts/build-portable.sh):
 *   - the artifact is a real ELF: no bash / tar / gzip needed on the target,
 *   - no `grep -a` scan over a 30 MB file on every start,
 *   - it is statically linked against zlib, so the only runtime dependency is
 *     the kernel + glibc (the embedded Node.js binary brings its own needs).
 *
 * Build: see scripts/build-portable-elf.sh
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <zlib.h>

#define TRAILER_MAGIC "CAELF001"
#define TRAILER_SIZE 24 /* magic(8) + payload_len(8) + build_id(8) */
#define READY_MARKER ".ready"

static void die(const char *what) {
	fprintf(stderr, "code-agent: %s: %s\n", what, strerror(errno));
	exit(1);
}

static void die_msg(const char *msg) {
	fprintf(stderr, "code-agent: %s\n", msg);
	exit(1);
}

/* Resolve the path of the running executable (works through symlinks). */
static char *self_path(const char *argv0) {
	char buf[4096];
	ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
	if (n > 0) {
		buf[n] = '\0';
		return strdup(buf);
	}
	if (argv0 && *argv0) {
		char *real = realpath(argv0, NULL);
		if (real) return real;
		return strdup(argv0);
	}
	die_msg("cannot resolve own executable path");
	return NULL;
}

static int mkdir_p(const char *path) {
	char tmp[4096];
	size_t len = strlen(path);
	if (len == 0 || len >= sizeof(tmp)) {
		errno = ENAMETOOLONG;
		return -1;
	}
	memcpy(tmp, path, len + 1);
	for (size_t i = 1; i < len; i++) {
		if (tmp[i] != '/') continue;
		tmp[i] = '\0';
		if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
		tmp[i] = '/';
	}
	if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
	return 0;
}

static int file_exists(const char *path) {
	struct stat st;
	return stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

static uint64_t rd_u64(const unsigned char *p) {
	uint64_t v = 0;
	for (int i = 7; i >= 0; i--) v = (v << 8) | p[i];
	return v;
}

static uint32_t rd_u32(const unsigned char *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

/* Inflate one container entry into <dir>/<name>. */
static int extract_entry(const char *dir, const char *name, const unsigned char *comp,
			 uint64_t raw_len, uint64_t comp_len) {
	char final_path[4096];
	char tmp_path[4096];
	snprintf(final_path, sizeof(final_path), "%s/%s", dir, name);
	snprintf(tmp_path, sizeof(tmp_path), "%s/.%s.tmp.%ld", dir, name, (long)getpid());

	unsigned char *raw = malloc(raw_len ? raw_len : 1);
	if (!raw) {
		errno = ENOMEM;
		return -1;
	}
	uLongf out_len = (uLongf)raw_len;
	int rc = uncompress(raw, &out_len, comp, (uLong)comp_len);
	if (rc != Z_OK || out_len != raw_len) {
		free(raw);
		errno = EINVAL;
		return -1;
	}

	mode_t mode = (strcmp(name, "node") == 0) ? 0755 : 0644;
	int fd = open(tmp_path, O_CREAT | O_WRONLY | O_TRUNC, mode);
	if (fd < 0) {
		free(raw);
		return -1;
	}
	size_t off = 0;
	while (off < raw_len) {
		ssize_t w = write(fd, raw + off, raw_len - off);
		if (w <= 0) {
			if (errno == EINTR) continue;
			close(fd);
			unlink(tmp_path);
			free(raw);
			return -1;
		}
		off += (size_t)w;
	}
	if (fchmod(fd, mode) != 0) { /* best effort */ }
	close(fd);
	free(raw);
	if (rename(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return -1;
	}
	return 0;
}

/* Extract the whole payload into dir; returns 0 on success. */
static int extract_all(const char *dir, const unsigned char *payload, uint64_t payload_len) {
	if (mkdir_p(dir) != 0) return -1;
	uint64_t off = 0;
	while (off + 4 <= payload_len) {
		uint32_t name_len = rd_u32(payload + off);
		off += 4;
		if (name_len == 0 || name_len > 255 || off + name_len + 16 > payload_len) {
			errno = EINVAL;
			return -1;
		}
		char name[256];
		memcpy(name, payload + off, name_len);
		name[name_len] = '\0';
		off += name_len;
		uint64_t raw_len = rd_u64(payload + off);
		off += 8;
		uint64_t comp_len = rd_u64(payload + off);
		off += 8;
		if (off + comp_len > payload_len) {
			errno = EINVAL;
			return -1;
		}
		if (extract_entry(dir, name, payload + off, raw_len, comp_len) != 0) return -1;
		off += comp_len;
	}
	if (off != payload_len) {
		errno = EINVAL;
		return -1;
	}
	char marker[4096];
	snprintf(marker, sizeof(marker), "%s/%s", dir, READY_MARKER);
	int fd = open(marker, O_CREAT | O_WRONLY | O_TRUNC, 0644);
	if (fd >= 0) close(fd);
	return 0;
}

static int cache_ready(const char *dir) {
	char node[4096], js[4096], marker[4096];
	snprintf(node, sizeof(node), "%s/node", dir);
	snprintf(js, sizeof(js), "%s/agent-cli.js", dir);
	snprintf(marker, sizeof(marker), "%s/%s", dir, READY_MARKER);
	return file_exists(node) && file_exists(js) && file_exists(marker);
}

int main(int argc, char **argv) {
	char *self = self_path(argc > 0 ? argv[0] : NULL);

	int fd = open(self, O_RDONLY);
	if (fd < 0) die("cannot open own executable");
	struct stat st;
	if (fstat(fd, &st) != 0) die("cannot stat own executable");
	uint64_t size = (uint64_t)st.st_size;
	if (size < TRAILER_SIZE) die_msg("artifact is truncated (no trailer)");

	unsigned char trailer[TRAILER_SIZE];
	if (pread(fd, trailer, TRAILER_SIZE, (off_t)(size - TRAILER_SIZE)) != (ssize_t)TRAILER_SIZE)
		die("cannot read trailer");
	if (memcmp(trailer, TRAILER_MAGIC, 8) != 0) die_msg("artifact is corrupt (bad trailer magic)");
	uint64_t payload_len = rd_u64(trailer + 8);
	uint64_t build_id = rd_u64(trailer + 16);
	if (payload_len == 0 || payload_len + TRAILER_SIZE > size) die_msg("artifact is corrupt (bad payload length)");
	uint64_t payload_off = size - TRAILER_SIZE - payload_len;

	unsigned char *payload = malloc(payload_len);
	if (!payload) die_msg("out of memory reading payload");
	uint64_t got = 0;
	while (got < payload_len) {
		ssize_t r = pread(fd, payload + got, payload_len - got, (off_t)(payload_off + got));
		if (r <= 0) {
			if (r < 0 && errno == EINTR) continue;
			die("cannot read payload");
		}
		got += (uint64_t)r;
	}
	close(fd);

	/* Cache location: explicit override, then XDG, then ~/.cache, then /tmp. */
	char base[4096];
	const char *override = getenv("CODEAGENT_RUN_DIR");
	const char *xdg = getenv("XDG_CACHE_HOME");
	const char *home = getenv("HOME");
	if (override && *override) {
		snprintf(base, sizeof(base), "%s", override);
	} else if (xdg && *xdg) {
		snprintf(base, sizeof(base), "%s/codeagent-run", xdg);
	} else if (home && *home) {
		snprintf(base, sizeof(base), "%s/.cache/codeagent-run", home);
	} else {
		snprintf(base, sizeof(base), "/tmp/codeagent-run");
	}

	char dir[4096];
	snprintf(dir, sizeof(dir), "%s/%llu-%llu", base, (unsigned long long)payload_len,
		 (unsigned long long)build_id);

	if (!cache_ready(dir)) {
		if (extract_all(dir, payload, payload_len) != 0) {
			/* Fall back to /tmp when the preferred cache is not writable. */
			snprintf(dir, sizeof(dir), "/tmp/codeagent-run/%llu-%llu",
				 (unsigned long long)payload_len, (unsigned long long)build_id);
			if (!cache_ready(dir) && extract_all(dir, payload, payload_len) != 0)
				die("failed to extract the embedded runtime");
		}
	}
	free(payload);

	char node_path[4096], js_path[4096];
	snprintf(node_path, sizeof(node_path), "%s/node", dir);
	snprintf(js_path, sizeof(js_path), "%s/agent-cli.js", dir);

	/* argv[0] is the node path, argv[1] the bundle; the caller's args follow.
	 * `argc` is at least 1 for every real invocation, but execve() may legally
	 * pass an empty argv, so clamp it instead of writing past the array. */
	int nargs = argc > 0 ? argc : 1;
	char **args = calloc((size_t)nargs + 2, sizeof(char *));
	if (!args) die_msg("out of memory building argv");
	args[0] = node_path;
	args[1] = js_path;
	for (int i = 1; i < nargs; i++) args[i + 1] = argv[i];
	args[nargs + 1] = NULL;

	execv(node_path, args);
	die("cannot exec the embedded node runtime");
	return 1;
}
