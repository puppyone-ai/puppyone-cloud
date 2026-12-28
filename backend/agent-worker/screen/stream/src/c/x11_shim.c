/* Minimal X11 XShm + XDamage event-driven capture & XTest input injection shim
 * for virtual desktops and personal Linux computers.
 *
 * - Subscribes to XDamage (XDamageReportNonEmpty) + root StructureNotify so
 *   `po_x11_wait_damage` wakes within <1ms on any X11 paint/resize and drops
 *   idle CPU usage to ~0% when the desktop is static.
 * - Dynamically tracks Xvnc / XRandR root geometry changes with automatic SHM
 *   reallocation.
 */

#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/Xdamage.h>
#include "x11_monitor.h"

/* Prefer the requested screen and its primary monitor. X screens are
 * independent roots, unlike multiple monitors arranged on a single root. */
int po_x11_displays(const char *display_name, PoX11Target *out, int capacity) {
    if (!display_name || display_name[0] != ':' || !out || capacity <= 0) return 0;
    Display *dpy = XOpenDisplay(display_name);
    if (!dpy) return 0;
    int randr = po_x11_has_monitors(dpy);
    int n = 0;
    for (int k = 0; k < ScreenCount(dpy) && n < capacity; ++k) {
        int screen = (DefaultScreen(dpy) + k) % ScreenCount(dpy);
        Window window = RootWindow(dpy, screen);
        XWindowAttributes root;
        if (!XGetWindowAttributes(dpy, window, &root)) continue;
        if (!randr) {
            if (root.width >= 16 && root.height >= 16)
                out[n++] = (PoX11Target){screen, 0};
            continue;
        }
        int count = 0;
        XRRMonitorInfo *monitors = XRRGetMonitors(dpy, window, True, &count);
        if (!monitors) continue;
        for (int primary = 1; primary >= 0; --primary) {
            for (int i = 0; i < count && n < capacity; ++i) {
                XRRMonitorInfo *m = &monitors[i];
                PoX11Rect rect;
                if (!!m->primary != primary || !po_x11_monitor_rect(&root, m, &rect))
                    continue;
                out[n++] = (PoX11Target){screen, (uint32_t)m->name};
            }
        }
        XRRFreeMonitors(monitors);
    }
    XCloseDisplay(dpy);
    return n;
}

static int po_x11_has_input(Display *dpy) {
    int event, error, major, minor;
    return XTestQueryExtension(dpy, &event, &error, &major, &minor);
}

int po_x11_control_available(const char *display_name) {
    if (!display_name || display_name[0] != ':') return 0;
    Display *dpy = XOpenDisplay(display_name);
    if (!dpy) return 0;
    int available = po_x11_has_input(dpy);
    XCloseDisplay(dpy);
    return available;
}

typedef struct {
    Display *dpy;
    Window root;
    PoX11Target target;
    int use_shm;
    int shm_permissions;
    XImage *shm_img;
    XShmSegmentInfo shm_info;
    int width;
    int height;
    int shm_attached;
    int use_damage;
    int damage_event_base;
    Damage damage;
    int dirty;
} PoX11Capture;

static void po_x11_detach_shm(PoX11Capture *cap) {
    if (!cap) return;
    if (cap->shm_attached && cap->dpy) {
        XShmDetach(cap->dpy, &cap->shm_info);
        cap->shm_attached = 0;
    }
    if (cap->shm_img) {
        XDestroyImage(cap->shm_img);
        cap->shm_img = NULL;
    }
    if (cap->shm_info.shmaddr && cap->shm_info.shmaddr != (char *)-1) {
        shmdt(cap->shm_info.shmaddr);
        cap->shm_info.shmaddr = NULL;
    }
    if (cap->shm_info.shmid >= 0) {
        shmctl(cap->shm_info.shmid, IPC_RMID, 0);
        cap->shm_info.shmid = -1;
    }
}

static int po_x11_ensure_shm(PoX11Capture *cap, int w, int h) {
    if (!cap->use_shm) return 0;
    if (cap->shm_attached && cap->width == w && cap->height == h && cap->shm_img) {
        return 1;
    }
    po_x11_detach_shm(cap);

    cap->shm_info.shmid = -1;
    cap->shm_info.shmaddr = NULL;
    cap->shm_img = XShmCreateImage(
        cap->dpy,
        DefaultVisual(cap->dpy, cap->target.screen),
        DefaultDepth(cap->dpy, cap->target.screen),
        ZPixmap,
        NULL,
        &cap->shm_info,
        (unsigned int)w,
        (unsigned int)h
    );
    if (!cap->shm_img) {
        cap->use_shm = 0;
        return 0;
    }

    size_t bytes = (size_t)cap->shm_img->bytes_per_line * (size_t)cap->shm_img->height;
    cap->shm_info.shmid = shmget(IPC_PRIVATE, bytes, IPC_CREAT | cap->shm_permissions);
    if (cap->shm_info.shmid < 0) {
        po_x11_detach_shm(cap);
        cap->use_shm = 0;
        return 0;
    }
    cap->shm_info.shmaddr = cap->shm_img->data = (char *)shmat(cap->shm_info.shmid, 0, 0);
    if (cap->shm_info.shmaddr == (char *)-1) {
        cap->shm_info.shmaddr = NULL;
        po_x11_detach_shm(cap);
        cap->use_shm = 0;
        return 0;
    }
    cap->shm_info.readOnly = False;
    if (!XShmAttach(cap->dpy, &cap->shm_info)) {
        po_x11_detach_shm(cap);
        cap->use_shm = 0;
        return 0;
    }
    /* Mark for automatic kernel reclamation on detach or exit. */
    shmctl(cap->shm_info.shmid, IPC_RMID, 0);
    cap->shm_info.shmid = -1;
    cap->shm_attached = 1;
    cap->width = w;
    cap->height = h;
    return 1;
}

static int po_x11_drain_damage(PoX11Capture *cap) {
    int saw = 0;
    while (XPending(cap->dpy) > 0) {
        XEvent ev;
        XNextEvent(cap->dpy, &ev);
        if (cap->use_damage && ev.type == cap->damage_event_base + XDamageNotify) {
            saw = 1;
        } else if (ev.type == ConfigureNotify) {
            saw = 1;
        }
    }
    if (saw && cap->use_damage && cap->damage) {
        XDamageSubtract(cap->dpy, cap->damage, None, None);
        XFlush(cap->dpy);
    }
    return saw;
}

PoX11Capture *po_x11_open(const char *display_name, PoX11Target target) {
    Display *dpy = XOpenDisplay(display_name && display_name[0] ? display_name : NULL);
    if (!dpy) {
        return NULL;
    }
    int vm_root = target.screen == -1;
    if (!po_x11_select(dpy, &target)) {
        XCloseDisplay(dpy);
        return NULL;
    }
    PoX11Capture *cap = (PoX11Capture *)calloc(1, sizeof(PoX11Capture));
    if (!cap) {
        XCloseDisplay(dpy);
        return NULL;
    }
    cap->dpy = dpy;
    cap->target = target;
    cap->root = RootWindow(dpy, cap->target.screen);
    cap->use_shm = XShmQueryExtension(dpy) ? 1 : 0;
    /* Only the isolated virtual desktop runs Xvnc under a different uid
     * than the transport. Personal monitors stay private to the OS user. */
    cap->shm_permissions = vm_root ? 0666 : 0600;
    cap->shm_info.shmid = -1;
    cap->dirty = 1;

    int err_base = 0;
    if (XDamageQueryExtension(dpy, &cap->damage_event_base, &err_base)) {
        cap->damage = XDamageCreate(dpy, cap->root, XDamageReportNonEmpty);
        if (cap->damage) {
            cap->use_damage = 1;
            XSelectInput(dpy, cap->root, StructureNotifyMask);
            XFlush(dpy);
        }
    }
    return cap;
}

/* Blocks up to `timeout_ms` waiting for any XDamage paint or root resize.
 * Returns:
 *   1 -> damage or resize detected (or XDamage unavailable: caller should poll-grab)
 *   0 -> timeout elapsed with zero screen mutations (idle)
 */
int po_x11_wait_damage(PoX11Capture *cap, int timeout_ms) {
    if (!cap || !cap->dpy) return 0;
    if (timeout_ms < 0) timeout_ms = 0;
    if (!cap->use_damage) {
        if (timeout_ms > 0) {
            poll(NULL, 0, timeout_ms);
        }
        return 1;
    }

    if (po_x11_drain_damage(cap)) {
        cap->dirty = 1;
    }
    if (cap->dirty) {
        cap->dirty = 0;
        return 1;
    }

    struct pollfd pfd;
    pfd.fd = ConnectionNumber(cap->dpy);
    pfd.events = POLLIN;
    pfd.revents = 0;
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc > 0 && (pfd.revents & POLLIN)) {
        if (po_x11_drain_damage(cap)) {
            return 1;
        }
    }
    return 0;
}

int po_x11_has_damage_ext(PoX11Capture *cap) {
    return (cap && cap->use_damage) ? 1 : 0;
}

int po_x11_grab_bgra(
    PoX11Capture *cap,
    uint8_t *dst_bgra,
    size_t dst_cap,
    int *out_width,
    int *out_height
) {
    if (!cap || !cap->dpy || !out_width || !out_height) return -1;

    /* Clear any pending damage right before snapshot so mutations arriving
     * during XShmGetImage trigger a fresh XDamageNotify for the next tick. */
    if (cap->use_damage && cap->damage) {
        po_x11_drain_damage(cap);
    }

    PoX11Rect rect;
    if (!po_x11_resolve(cap->dpy, cap->target, &rect)) return -1;
    int w = rect.width;
    int h = rect.height;

    *out_width = w;
    *out_height = h;

    size_t needed = (size_t)w * (size_t)h * 4;
    if (!dst_bgra || dst_cap < needed) {
        return 0; /* Caller should grow buffer and retry. */
    }

    XImage *img = NULL;
    int owned = 0;
    if (po_x11_ensure_shm(cap, w, h) && XShmGetImage(cap->dpy, cap->root, cap->shm_img, rect.x, rect.y, AllPlanes)) {
        img = cap->shm_img;
    } else {
        img = XGetImage(cap->dpy, cap->root, rect.x, rect.y, (unsigned int)w, (unsigned int)h, AllPlanes, ZPixmap);
        owned = 1;
    }
    if (!img) return -1;

    if (img->bits_per_pixel == 32 && img->blue_mask == 0xff && img->green_mask == 0xff00 && img->red_mask == 0xff0000) {
        for (int y = 0; y < h; y++) {
            memcpy(dst_bgra + (size_t)y * (size_t)w * 4,
                   img->data + (size_t)y * (size_t)img->bytes_per_line,
                   (size_t)w * 4);
        }
    } else {
        for (int y = 0; y < h; y++) {
            uint8_t *row = dst_bgra + (size_t)y * (size_t)w * 4;
            for (int x = 0; x < w; x++) {
                unsigned long px = XGetPixel(img, x, y);
                row[x * 4 + 0] = (uint8_t)(px & 0xff);
                row[x * 4 + 1] = (uint8_t)((px >> 8) & 0xff);
                row[x * 4 + 2] = (uint8_t)((px >> 16) & 0xff);
                row[x * 4 + 3] = 0xff;
            }
        }
    }

    if (owned) {
        XDestroyImage(img);
    }
    return 1;
}

void po_x11_close(PoX11Capture *cap) {
    if (!cap) return;
    po_x11_detach_shm(cap);
    if (cap->dpy) {
        if (cap->use_damage && cap->damage) {
            XDamageDestroy(cap->dpy, cap->damage);
            cap->damage = 0;
        }
        XCloseDisplay(cap->dpy);
    }
    free(cap);
}

/* Dedicated Display handle for XTest input injection (separate from capture thread). */
typedef struct {
    Display *dpy;
    PoX11Target target;
    uint8_t prev_mask;
} PoX11Input;

PoX11Input *po_x11_input_open(const char *display_name, PoX11Target target) {
    Display *dpy = XOpenDisplay(display_name && display_name[0] ? display_name : NULL);
    if (!dpy) return NULL;
    if (!po_x11_has_input(dpy) || !po_x11_select(dpy, &target)) {
        XCloseDisplay(dpy);
        return NULL;
    }
    PoX11Input *inp = (PoX11Input *)calloc(1, sizeof(PoX11Input));
    if (!inp) {
        XCloseDisplay(dpy);
        return NULL;
    }
    inp->dpy = dpy;
    inp->target = target;
    return inp;
}

void po_x11_pointer(PoX11Input *inp, uint8_t mask, int x, int y) {
    if (!inp || !inp->dpy) return;
    PoX11Rect rect;
    if (!inp->target.monitor) {
        /* The VM owns its entire root. Keep motion free of X11 round trips. */
        XTestFakeMotionEvent(inp->dpy, inp->target.screen, x, y, CurrentTime);
    } else if (po_x11_resolve(inp->dpy, inp->target, &rect)) {
        int local_x = x < 0 ? 0 : (x >= rect.width ? rect.width - 1 : x);
        int local_y = y < 0 ? 0 : (y >= rect.height ? rect.height - 1 : y);
        XTestFakeMotionEvent(inp->dpy, inp->target.screen, rect.x + local_x, rect.y + local_y, CurrentTime);
    } else {
        /* Permit button release on hot unplug, with no motion or new clicks. */
        mask = 0;
    }
    uint8_t diff = inp->prev_mask ^ mask;
    /* RFB bits 0..6 map directly to X11 buttons 1..7 (left, mid, right, wheel up/down/left/right). */
    for (int bit = 0; bit < 7; bit++) {
        if (diff & (1u << bit)) {
            Bool down = (mask & (1u << bit)) ? True : False;
            XTestFakeButtonEvent(inp->dpy, (unsigned int)(bit + 1), down, CurrentTime);
        }
    }
    inp->prev_mask = mask;
    XFlush(inp->dpy);
}

void po_x11_key(PoX11Input *inp, uint32_t keysym, int down) {
    if (!inp || !inp->dpy) return;
    PoX11Rect rect;
    if (down && inp->target.monitor && !po_x11_resolve(inp->dpy, inp->target, &rect)) return;
    KeyCode kc = XKeysymToKeycode(inp->dpy, (KeySym)keysym);
    if (kc == 0) return;
    XTestFakeKeyEvent(inp->dpy, kc, down ? True : False, CurrentTime);
    XFlush(inp->dpy);
}

void po_x11_input_close(PoX11Input *inp) {
    if (!inp) return;
    if (inp->dpy) {
        XCloseDisplay(inp->dpy);
    }
    free(inp);
}
