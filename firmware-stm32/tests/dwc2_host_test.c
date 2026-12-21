// Host-only model of the pinned DWC2 periodic IN retry and SOF handlers.
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

enum {
  GINTSTS_SOF = 8, GINTMSK_SOFM = 8, HCINT_HALTED = 2, HCINT_NYET = 64,
  HCD_XFER_PERIOD_SPLIT_NYET_MAX = 3, CFG_TUH_DWC2_ENDPOINT_MAX = 2, TUSB_SPEED_HIGH = 2
};
#define HCCHAR_CHENA (1u << 31)
typedef struct { uint32_t ep_type:2, odd_frame:1, enable:1; } Characteristics;
typedef struct {
  union { uint32_t hcchar; Characteristics hcchar_bm; };
  struct { bool split_en, split_compl; } hcsplt_bm;
  struct { unsigned pid; } hctsiz_bm;
} dwc2_channel_t;
typedef struct {
  unsigned gintmsk, gintsts, hfnum;
  dwc2_channel_t channel[2];
} dwc2_regs_t;
typedef struct {
  unsigned ep_id, halted_nyet, period_split_nyet_count, halted_sof_schedule;
} hcd_xfer_t;
typedef struct {
  union { uint32_t hcchar; Characteristics hcchar_bm; };
  unsigned uframe_countdown, uframe_interval, next_pid;
} hcd_endpoint_t;
static struct { hcd_xfer_t xfer[2]; hcd_endpoint_t edpt[2]; } _hcd_data;
static dwc2_regs_t regs;
static unsigned kicks[2], released, posts;
static bool full;
#define DWC2_REG(port) ((void)(port), &regs)
#define tu_min32(a,b) ((a) < (b) ? (a) : (b))
static unsigned hprt_speed_get(dwc2_regs_t *r) { (void)r; return 0; }
static bool edpt_is_periodic(unsigned type) { return type == 3; }
static bool edpt_xfer_kickoff(dwc2_regs_t *r, uint8_t id) {
  (void)r;
  if (full) return false;
  kicks[id]++;
  return true;
}
static void channel_dealloc(dwc2_regs_t *r, uint8_t id) { (void)r; (void)id; released++; }
static void channel_disable(dwc2_regs_t *r, dwc2_channel_t *c) { (void)r; (void)c; }
static bool channel_send_in_token(dwc2_regs_t *r, dwc2_channel_t *c) {
  (void)r; (void)c;
  if (full) return false;
  posts++;
  return true;
}

#include "host_handlers.inc"

static void nak(unsigned id, unsigned interval) {
  _hcd_data.xfer[id].ep_id = id;
  _hcd_data.edpt[id].hcchar_bm.enable = 1;
  _hcd_data.edpt[id].hcchar_bm.ep_type = regs.channel[id].hcchar_bm.ep_type = 3;
  _hcd_data.edpt[id].uframe_interval = interval * 8;
  channel_xfer_in_retry(&regs, id, HCINT_HALTED);
}

// Record the write to GINTSTS. Hardware clears every bit written as one.
static bool frame(void) {
  regs.gintsts = 0;
  regs.hfnum++;
  if (!handle_sof_irq(1, true)) regs.gintmsk &= ~GINTMSK_SOFM;
  return regs.gintsts == GINTSTS_SOF;
}

int main(void) {
  nak(0, 4);
  unsigned initial_ack = regs.gintsts;
  assert(regs.gintmsk & GINTMSK_SOFM);
  if (!frame()) {
    fprintf(stderr, "SOF still pending after one frame\n");
    return 1;
  }
  assert(initial_ack == GINTSTS_SOF);
  assert(!kicks[0] && _hcd_data.edpt[0].uframe_countdown == 16);
  regs.gintsts = 0;
  nak(1, 2);
  assert(!regs.gintsts); // already armed, don't discard another endpoint's SOF
  assert(frame() && !kicks[0] && kicks[1] == 1);
  assert(frame() && kicks[0] == 1 && kicks[1] == 1);
  assert(frame() && !(regs.gintmsk & GINTMSK_SOFM));

  nak(1, 1);
  assert(posts == 1 && released == 2 && !regs.gintmsk);
  assert(regs.channel[1].hcchar_bm.odd_frame == 1);
  full = true;
  nak(1, 1);
  assert(released == 3 && (regs.gintmsk & GINTMSK_SOFM));
  assert(frame() && kicks[1] == 1); // failed kickoff must remain scheduled
  full = false;
  assert(frame() && kicks[1] == 2);
  return 0;
}
