/* The screen index selects the X root. A RandR monitor's name atom survives
 * changes to list order, resolution and origin within this X server session. */
#ifndef PO_X11_MONITOR_H
#define PO_X11_MONITOR_H
#include <stdint.h>
#include <X11/Xlib.h>
#include <X11/extensions/Xrandr.h>

typedef struct {
    int32_t screen;
    uint32_t monitor;
} PoX11Target;

typedef struct {
    int x, y, width, height;
} PoX11Rect;

static int po_x11_has_monitors(Display *dpy) {
    int event, error, major = 0, minor = 0;
    return XRRQueryExtension(dpy, &event, &error) &&
           XRRQueryVersion(dpy, &major, &minor) &&
           (major > 1 || (major == 1 && minor >= 5));
}

static int po_x11_monitor_rect(const XWindowAttributes *root,
                               const XRRMonitorInfo *m, PoX11Rect *rect) {
    if (!m->name || m->x < 0 || m->y < 0 || m->width < 16 || m->height < 16 ||
        m->x > root->width - m->width || m->y > root->height - m->height) {
        return 0;
    }
    *rect = (PoX11Rect){m->x, m->y, m->width & ~1, m->height & ~1};
    return 1;
}

/* Screen -1 is the standalone VM's root. Only X servers predating RandR
 * monitors advertise monitor 0 to personal clients. A disappearing monitor
 * must never turn a selection into the whole desktop. */
static int po_x11_resolve(Display *dpy, PoX11Target target, PoX11Rect *rect) {
    if (target.screen < 0 || target.screen >= ScreenCount(dpy)) return 0;
    Window window = RootWindow(dpy, target.screen);
    XWindowAttributes root;
    if (!XGetWindowAttributes(dpy, window, &root)) return 0;
    if (!target.monitor) {
        *rect = (PoX11Rect){0, 0, root.width & ~1, root.height & ~1};
        return rect->width >= 16 && rect->height >= 16;
    }
    int count = 0, found = 0;
    XRRMonitorInfo *monitors = XRRGetMonitors(dpy, window, True, &count);
    if (!monitors) return 0;
    for (int i = 0; i < count; ++i) {
        if (monitors[i].name == target.monitor) {
            found = po_x11_monitor_rect(&root, &monitors[i], rect);
            break;
        }
    }
    XRRFreeMonitors(monitors);
    return found;
}

static int po_x11_select(Display *dpy, PoX11Target *target) {
    if (target->screen == -1 && !target->monitor) {
        target->screen = DefaultScreen(dpy);
    } else if (po_x11_has_monitors(dpy) != (target->monitor != 0)) {
        return 0;
    }
    PoX11Rect initial;
    return po_x11_resolve(dpy, *target, &initial);
}

#endif
