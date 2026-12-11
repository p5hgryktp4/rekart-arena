/*
 * ReKart Arena — Minimal Auditable AMD SEV-SNP Raw Report Reader (/dev/sev-guest)
 *
 * Calls the standard Linux kernel `SNP_GET_REPORT` ioctl on `/dev/sev-guest`
 * with optional 64-byte hex user_data (binding publicKeySha256 into report_data)
 * and writes the raw >= 1184-byte AMD hardware-signed ATT_REPORT to <out-path>.
 *
 * Usage:
 *   sev-snp-report <out-report-path> [user-data-bin-path]
 */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define SEV_GUEST_IOC_TYPE 'S'

struct snp_report_req {
  uint8_t user_data[64];
  uint32_t vmpl;
  uint8_t rsvd[28];
};

struct snp_report_resp {
  uint32_t status;
  uint32_t report_size;
  uint8_t rsvd[24];
  uint8_t report[3968];
};

struct snp_guest_request_ioctl {
  uint8_t msg_version;
  uint64_t req_data;
  uint64_t resp_data;
  uint64_t exitinfo2;
};

#define SNP_GET_REPORT _IOWR(SEV_GUEST_IOC_TYPE, 0x0, struct snp_guest_request_ioctl)

int main(int argc, char **argv) {
  if (argc < 2 || argc > 3) {
    fprintf(stderr, "Usage: %s <out-report-path> [user-data-bin-path]\n", argv[0]);
    return 2;
  }

  struct snp_report_req req;
  struct snp_report_resp resp;
  struct snp_guest_request_ioctl io;
  memset(&req, 0, sizeof(req));
  memset(&resp, 0, sizeof(resp));
  memset(&io, 0, sizeof(io));

  if (argc == 3) {
    int ufd = open(argv[2], O_RDONLY);
    if (ufd < 0) {
      fprintf(stderr, "sev-snp-report: open user_data failed: %s\n", strerror(errno));
      return 3;
    }
    ssize_t nr = read(ufd, req.user_data, sizeof(req.user_data));
    close(ufd);
    if (nr < 0) {
      fprintf(stderr, "sev-snp-report: read user_data failed: %s\n", strerror(errno));
      return 3;
    }
  }

  int fd = open("/dev/sev-guest", O_RDWR);
  if (fd < 0) {
    fprintf(stderr, "sev-snp-report: open /dev/sev-guest failed: %s\n", strerror(errno));
    return 4;
  }

  io.msg_version = 1;
  io.req_data = (uint64_t)(uintptr_t)&req;
  io.resp_data = (uint64_t)(uintptr_t)&resp;

  int rc = ioctl(fd, SNP_GET_REPORT, &io);
  int saved_errno = errno;
  close(fd);
  if (rc < 0) {
    fprintf(stderr, "sev-snp-report: SNP_GET_REPORT ioctl failed: %s (exitinfo2=0x%llx)\n",
            strerror(saved_errno), (unsigned long long)io.exitinfo2);
    return 5;
  }
  if (resp.status != 0 || resp.report_size < 1184 || resp.report_size > sizeof(resp.report)) {
    fprintf(stderr, "sev-snp-report: unexpected firmware status=%u size=%u\n",
            resp.status, resp.report_size);
    return 6;
  }

  int ofd = open(argv[1], O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (ofd < 0) {
    fprintf(stderr, "sev-snp-report: open output failed: %s\n", strerror(errno));
    return 7;
  }
  size_t written = 0;
  while (written < resp.report_size) {
    ssize_t nw = write(ofd, resp.report + written, resp.report_size - written);
    if (nw <= 0) {
      close(ofd);
      fprintf(stderr, "sev-snp-report: write failed: %s\n", strerror(errno));
      return 8;
    }
    written += (size_t)nw;
  }
  close(ofd);
  return 0;
}
