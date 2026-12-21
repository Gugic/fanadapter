// No SysTick ISR, HAL_Delay or USB task in this model. A detached board must
// reach the reset request even when no further interrupts arrive.
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static bool masked, detached, reset, running;
static uint32_t token, polls;
#define BOOT_TOKEN_ADDR (&token)
#define BOOT_TOKEN_MAGIC 0xB007F1A5u
#define HSI_VALUE 64000000u
#define SysTick_LOAD_RELOAD_Msk 0xffffffu
#define SysTick_CTRL_CLKSOURCE_Msk 4u
#define SysTick_CTRL_ENABLE_Msk 1u
#define SysTick_CTRL_COUNTFLAG_Msk (1u << 16)
#define RCC_AHB1ENR_USB1OTGHSEN (1u << 25)
#define RCC_AHB1ENR_USB2OTGFSEN (1u << 27)
static struct { volatile uint32_t AHB1ENR; } clocks;
#define RCC (&clocks)

typedef struct { uint32_t CTRL, LOAD, VAL; } Counter;
static Counter counter;
static Counter *timer(void) {
  assert(detached && masked && !reset);
  assert(clocks.AHB1ENR == UINT32_MAX);
  if (counter.CTRL & SysTick_CTRL_ENABLE_Msk) {
    assert(counter.CTRL == 5 && counter.LOAD == 6399999 && counter.VAL == 0);
    if (++polls == 7 && running) counter.CTRL |= SysTick_CTRL_COUNTFLAG_Msk;
  }
  return &counter;
}
#define SysTick timer()
static void __disable_irq(void) { masked = true; }
static void tud_disconnect(void) {
  assert(masked && !detached && !token);
  assert(clocks.AHB1ENR == UINT32_MAX);
  detached = true;
}
static void __DSB(void) {}
static void NVIC_SystemReset(void) {
  assert(masked && detached && token == BOOT_TOKEN_MAGIC && !reset);
  assert(clocks.AHB1ENR == (UINT32_MAX & ~(RCC_AHB1ENR_USB1OTGHSEN | RCC_AHB1ENR_USB2OTGFSEN)));
  reset = true;
}

static uint32_t s_boot_reset_status = UINT32_MAX;
enum {
  RCC_RSR_LPWRRSTF = 1, RCC_RSR_WWDG1RSTF = 2, RCC_RSR_IWDG1RSTF = 4,
  RCC_RSR_SFTRSTF = 8, RCC_RSR_PORRSTF = 16, RCC_RSR_BORRSTF = 32,
  RCC_RSR_PINRSTF = 64, RCC_RSR_CPURSTF = 128, RCC_RSR_D1RSTF = 256, RCC_RSR_D2RSTF = 512
};
static bool mounted, suspended;
static bool tud_mounted(void) { return mounted; }
static bool tud_suspended(void) { return suspended; }
static uint32_t HAL_GetTick(void) { return UINT32_MAX; }
typedef struct { uint32_t DSTS; } USB_OTG_DeviceTypeDef;
static USB_OTG_DeviceTypeDef device;
#define USB_OTG_DEVICE_BASE 0u
#define USB2_OTG_FS_PERIPH_BASE ((uintptr_t)&device)
#define USB_OTG_DSTS_FNSOF_Pos 8u
static char report[256];
#define console_event_printf(...) snprintf(report, sizeof report, __VA_ARGS__)

#include "handoff.inc"

int main(void) {
  for (int i = 0; i < 2; ++i) {
    masked = detached = reset = false;
    clocks.AHB1ENR = UINT32_MAX;
    token = polls = 0;
    counter = (Counter){0, 0, 123};
    running = (i == 0);
    request_bootloader_reboot();
    assert(reset);
    assert(running ? polls == 7 : polls > 7);
  }
  console_print_reset_status();
  assert(strstr(report, "usb_frame=-1\r\n"));
  mounted = true;
  device.DSTS = UINT32_MAX;
  console_print_reset_status();
  assert(strstr(report, "report_uptime_ms=4294967295"));
  assert(strstr(report, "usb_frame=2047\r\n"));
  device.DSTS = 0;
  console_print_reset_status();
  assert(strstr(report, "usb_frame=0\r\n"));
  suspended = true;
  console_print_reset_status();
  assert(strstr(report, "usb_frame=-1\r\n"));
  return 0;
}
