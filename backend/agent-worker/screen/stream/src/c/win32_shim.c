/* Windows DXGI Desktop Duplication (with GDI BitBlt fallback) capture
 * and Win32 SendInput / ChangeDisplaySettingsEx input injection shim
 * for `puppyone-stream` (D9).
 *
 * Strictly honest capture: tries DXGI Desktop Duplication first, then falls
 * back to GDI BitBlt on the real desktop DC. Never synthesizes fake pixels;
 * returns -1 if real desktop capture is unavailable.
 */

#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static const GUID PO_IID_IDXGIDevice = {
    0x54ec77fa, 0x1377, 0x44e6, {0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}
};
static const GUID PO_IID_IDXGIOutput1 = {
    0x00cddea8, 0x939b, 0x4b83, {0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}
};
static const GUID PO_IID_ID3D11Texture2D = {
    0x6f15aaf2, 0xd208, 0x4e89, {0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}
};

/* Display handles identify this session's exact output, even with multiple
 * GPUs. Never remap a disconnected personal monitor onto the primary one. */
typedef struct {
    HMONITOR handle;
    RECT bounds;
} PoMonitor;

typedef struct {
    uintptr_t *ids;
    int count, capacity;
} PoInventory;

static int po_unlocked(void) {
    char name[128];
    DWORD written;
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) return 0;
    BOOL ok = GetUserObjectInformationA(desktop, UOI_NAME, name, sizeof(name), &written);
    CloseDesktop(desktop);
    return ok && lstrcmpiA(name, "Default") == 0;
}

static BOOL CALLBACK po_add_monitor(HMONITOR handle, HDC dc, LPRECT rect, LPARAM param) {
    PoInventory *inventory = (PoInventory *)param;
    MONITORINFO info = {0};
    (void)dc;
    (void)rect;
    info.cbSize = sizeof(info);
    if (GetMonitorInfoA(handle, &info) && inventory->count < inventory->capacity) {
        int index = inventory->count++;
        if (index && (info.dwFlags & MONITORINFOF_PRIMARY)) {
            inventory->ids[index] = inventory->ids[0];
            index = 0;
        }
        inventory->ids[index] = (uintptr_t)handle;
    }
    return TRUE;
}

int po_win32_displays(uintptr_t *ids, int capacity) {
    PoInventory inventory = {ids, 0, capacity};
    if (!po_unlocked() || !EnumDisplayMonitors(NULL, NULL, po_add_monitor, (LPARAM)&inventory)) return 0;
    return inventory.count;
}

static int po_select(PoMonitor *monitor, const char *name) {
    MONITORINFO info = {0};
    info.cbSize = sizeof(info);
    if (name && !strncmp(name, "monitor-", 8)) {
        monitor->handle = (HMONITOR)(uintptr_t)strtoull(name + 8, NULL, 10);
    } else {
        uintptr_t ids[64];
        int index = name ? atoi(*name == ':' ? name + 1 : name) : 0;
        if (index < 0 || index >= po_win32_displays(ids, 64)) return 0;
        monitor->handle = (HMONITOR)ids[index];
    }
    if (!GetMonitorInfoA(monitor->handle, &info)) return 0;
    monitor->bounds = info.rcMonitor;
    return po_unlocked();
}

static int po_current(PoMonitor *monitor) {
    MONITORINFO info = {0};
    info.cbSize = sizeof(info);
    return GetMonitorInfoA(monitor->handle, &info) &&
           EqualRect(&monitor->bounds, &info.rcMonitor) && po_unlocked();
}

typedef struct {
    PoMonitor monitor;
    int use_dxgi;
    ID3D11Device *d3d_device;
    ID3D11DeviceContext *d3d_context;
    IDXGIOutputDuplication *dupl;
    ID3D11Texture2D *staging;
    int dxgi_w;
    int dxgi_h;
    uint8_t *last_bgra;
    size_t last_cap;
    int last_w;
    int last_h;
    int has_last;

    /* GDI fallback resources */
    HDC mem_dc;
    HBITMAP dib_bmp;
    void *dib_bits;
    int gdi_w;
    int gdi_h;
} PoWin32Capture;

static void po_win32_release_dxgi(PoWin32Capture *cap) {
    if (!cap) return;
    if (cap->staging) {
        ID3D11Texture2D_Release(cap->staging);
        cap->staging = NULL;
    }
    if (cap->dupl) {
        IDXGIOutputDuplication_Release(cap->dupl);
        cap->dupl = NULL;
    }
    if (cap->d3d_context) {
        ID3D11DeviceContext_Release(cap->d3d_context);
        cap->d3d_context = NULL;
    }
    if (cap->d3d_device) {
        ID3D11Device_Release(cap->d3d_device);
        cap->d3d_device = NULL;
    }
    cap->use_dxgi = 0;
    cap->dxgi_w = 0;
    cap->dxgi_h = 0;
}

static void po_win32_release_gdi(PoWin32Capture *cap) {
    if (!cap) return;
    if (cap->dib_bmp) {
        DeleteObject(cap->dib_bmp);
        cap->dib_bmp = NULL;
    }
    if (cap->mem_dc) {
        DeleteDC(cap->mem_dc);
        cap->mem_dc = NULL;
    }
    cap->dib_bits = NULL;
    cap->gdi_w = 0;
    cap->gdi_h = 0;
}

static int po_win32_init_dxgi(PoWin32Capture *cap) {
    HRESULT hr;
    IDXGIDevice *dxgi_dev = NULL;
    IDXGIAdapter *adapter = NULL;
    IDXGIOutput *output = NULL;
    IDXGIOutput1 *output1 = NULL;
    DXGI_OUTDUPL_DESC dupl_desc;
    D3D11_TEXTURE2D_DESC tex_desc;
    D3D_FEATURE_LEVEL feature_level;

    po_win32_release_dxgi(cap);

    hr = D3D11CreateDevice(
        NULL,
        D3D_DRIVER_TYPE_HARDWARE,
        NULL,
        0,
        NULL,
        0,
        D3D11_SDK_VERSION,
        &cap->d3d_device,
        &feature_level,
        &cap->d3d_context
    );
    if (FAILED(hr) || !cap->d3d_device || !cap->d3d_context) {
        po_win32_release_dxgi(cap);
        return 0;
    }

    hr = ID3D11Device_QueryInterface(cap->d3d_device, &PO_IID_IDXGIDevice, (void **)&dxgi_dev);
    if (FAILED(hr) || !dxgi_dev) goto fail;

    hr = IDXGIDevice_GetAdapter(dxgi_dev, &adapter);
    if (FAILED(hr) || !adapter) goto fail;

    for (UINT i = 0; ; ++i) {
        DXGI_OUTPUT_DESC desc;
        hr = IDXGIAdapter_EnumOutputs(adapter, i, &output);
        if (FAILED(hr) || !output) goto fail;
        if (SUCCEEDED(IDXGIOutput_GetDesc(output, &desc)) &&
            desc.Monitor == cap->monitor.handle && desc.Rotation == DXGI_MODE_ROTATION_IDENTITY)
            break;
        IDXGIOutput_Release(output);
        output = NULL;
    }

    hr = IDXGIOutput_QueryInterface(output, &PO_IID_IDXGIOutput1, (void **)&output1);
    if (FAILED(hr) || !output1) goto fail;

    hr = IDXGIOutput1_DuplicateOutput(output1, (IUnknown *)cap->d3d_device, &cap->dupl);
    if (FAILED(hr) || !cap->dupl) goto fail;

    memset(&dupl_desc, 0, sizeof(dupl_desc));
    IDXGIOutputDuplication_GetDesc(cap->dupl, &dupl_desc);
    if (dupl_desc.ModeDesc.Width < 16 || dupl_desc.ModeDesc.Height < 16) goto fail;

    memset(&tex_desc, 0, sizeof(tex_desc));
    tex_desc.Width = dupl_desc.ModeDesc.Width;
    tex_desc.Height = dupl_desc.ModeDesc.Height;
    tex_desc.MipLevels = 1;
    tex_desc.ArraySize = 1;
    tex_desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    tex_desc.SampleDesc.Count = 1;
    tex_desc.Usage = D3D11_USAGE_STAGING;
    tex_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

    hr = ID3D11Device_CreateTexture2D(cap->d3d_device, &tex_desc, NULL, &cap->staging);
    if (FAILED(hr) || !cap->staging) goto fail;

    cap->dxgi_w = (int)(dupl_desc.ModeDesc.Width & ~1u);
    cap->dxgi_h = (int)(dupl_desc.ModeDesc.Height & ~1u);
    cap->use_dxgi = 1;

    IDXGIOutput1_Release(output1);
    IDXGIOutput_Release(output);
    IDXGIAdapter_Release(adapter);
    IDXGIDevice_Release(dxgi_dev);
    return 1;

fail:
    if (output1) IDXGIOutput1_Release(output1);
    if (output) IDXGIOutput_Release(output);
    if (adapter) IDXGIAdapter_Release(adapter);
    if (dxgi_dev) IDXGIDevice_Release(dxgi_dev);
    po_win32_release_dxgi(cap);
    return 0;
}

static int po_win32_ensure_gdi_surface(PoWin32Capture *cap, HDC screen_dc, int w, int h) {
    BITMAPINFO bmi;
    if (cap->mem_dc && cap->dib_bmp && cap->dib_bits && cap->gdi_w == w && cap->gdi_h == h) {
        return 1;
    }
    po_win32_release_gdi(cap);

    cap->mem_dc = CreateCompatibleDC(screen_dc);
    if (!cap->mem_dc) return 0;

    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h; /* top-down BGRA */
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    cap->dib_bmp = CreateDIBSection(cap->mem_dc, &bmi, DIB_RGB_COLORS, &cap->dib_bits, NULL, 0);
    if (!cap->dib_bmp || !cap->dib_bits) {
        po_win32_release_gdi(cap);
        return 0;
    }
    SelectObject(cap->mem_dc, cap->dib_bmp);
    cap->gdi_w = w;
    cap->gdi_h = h;
    return 1;
}

static int po_win32_grab_gdi(
    PoWin32Capture *cap,
    uint8_t *dst_bgra,
    size_t dst_cap,
    int *out_width,
    int *out_height
) {
    int w = (cap->monitor.bounds.right - cap->monitor.bounds.left) & ~1;
    int h = (cap->monitor.bounds.bottom - cap->monitor.bounds.top) & ~1;
    size_t needed;
    HDC screen_dc;
    CURSORINFO ci;
    ICONINFO ii;

    if (w < 16 || h < 16) return -1;
    *out_width = w;
    *out_height = h;
    needed = (size_t)w * (size_t)h * 4;
    if (!dst_bgra || dst_cap < needed) {
        return 0; /* Caller should grow buffer and retry. */
    }

    screen_dc = GetDC(NULL);
    if (!screen_dc) return -1;

    if (!po_win32_ensure_gdi_surface(cap, screen_dc, w, h)) {
        ReleaseDC(NULL, screen_dc);
        return -1;
    }

    if (!BitBlt(cap->mem_dc, 0, 0, w, h, screen_dc, cap->monitor.bounds.left, cap->monitor.bounds.top, SRCCOPY | CAPTUREBLT)) {
        if (!BitBlt(cap->mem_dc, 0, 0, w, h, screen_dc, cap->monitor.bounds.left, cap->monitor.bounds.top, SRCCOPY)) {
            ReleaseDC(NULL, screen_dc);
            return -1;
        }
    }

    /* Best-effort cursor overlay onto GDI snapshot so viewers see the cursor. */
    memset(&ci, 0, sizeof(ci));
    ci.cbSize = sizeof(ci);
    if (GetCursorInfo(&ci) && (ci.flags & CURSOR_SHOWING) && ci.hCursor) {
        int draw_x = ci.ptScreenPos.x - cap->monitor.bounds.left;
        int draw_y = ci.ptScreenPos.y - cap->monitor.bounds.top;
        memset(&ii, 0, sizeof(ii));
        if (GetIconInfo(ci.hCursor, &ii)) {
            draw_x -= (int)ii.xHotspot;
            draw_y -= (int)ii.yHotspot;
            if (ii.hbmMask) DeleteObject(ii.hbmMask);
            if (ii.hbmColor) DeleteObject(ii.hbmColor);
        }
        DrawIconEx(cap->mem_dc, draw_x, draw_y, ci.hCursor, 0, 0, 0, NULL, DI_NORMAL);
    }

    GdiFlush();
    memcpy(dst_bgra, cap->dib_bits, needed);
    /* Force opaque alpha channel in BGRA8 output. */
    for (size_t i = 3; i < needed; i += 4) {
        dst_bgra[i] = 0xff;
    }
    ReleaseDC(NULL, screen_dc);
    return 1;
}

static int po_win32_store_last(PoWin32Capture *cap, const uint8_t *bgra, int w, int h) {
    size_t needed = (size_t)w * (size_t)h * 4;
    if (cap->last_cap < needed) {
        uint8_t *nb = (uint8_t *)realloc(cap->last_bgra, needed);
        if (!nb) return 0;
        cap->last_bgra = nb;
        cap->last_cap = needed;
    }
    memcpy(cap->last_bgra, bgra, needed);
    cap->last_w = w;
    cap->last_h = h;
    cap->has_last = 1;
    return 1;
}

PoWin32Capture *po_win32_open(const char *display_name) {
    PoWin32Capture *cap;
    SetProcessDPIAware();
    cap = (PoWin32Capture *)calloc(1, sizeof(PoWin32Capture));
    if (!cap) return NULL;
    if (!po_select(&cap->monitor, display_name)) {
        free(cap);
        return NULL;
    }

    /* Try DXGI Desktop Duplication first; fall back cleanly to GDI BitBlt. */
    if (!po_win32_init_dxgi(cap)) {
        int w = (cap->monitor.bounds.right - cap->monitor.bounds.left) & ~1;
        int h = (cap->monitor.bounds.bottom - cap->monitor.bounds.top) & ~1;
        if (w < 16 || h < 16) {
            free(cap);
            return NULL;
        }
    }
    return cap;
}

int po_win32_has_damage_ext(PoWin32Capture *cap) {
    (void)cap;
    /* Let capture_and_encode_loop pace captures cleanly with frame fingerprinting. */
    return 0;
}

int po_win32_wait_damage(PoWin32Capture *cap, int timeout_ms) {
    (void)cap;
    if (timeout_ms > 0) {
        Sleep((DWORD)timeout_ms);
    }
    return 1;
}

const char *po_win32_capture_backend(PoWin32Capture *cap) {
    if (!cap) return "none";
    return cap->use_dxgi ? "dxgi" : "gdi";
}

int po_win32_grab_bgra(
    PoWin32Capture *cap,
    uint8_t *dst_bgra,
    size_t dst_cap,
    int *out_width,
    int *out_height
) {
    if (!cap || !out_width || !out_height || !po_current(&cap->monitor)) return -1;

    if (cap->use_dxgi && cap->dupl && cap->staging) {
        int w = cap->dxgi_w;
        int h = cap->dxgi_h;
        size_t needed = (size_t)w * (size_t)h * 4;
        DXGI_OUTDUPL_FRAME_INFO frame_info;
        IDXGIResource *desktop_res = NULL;
        HRESULT hr;

        *out_width = w;
        *out_height = h;
        if (!dst_bgra || dst_cap < needed) {
            return 0; /* Caller should grow buffer and retry. */
        }

        memset(&frame_info, 0, sizeof(frame_info));
        hr = IDXGIOutputDuplication_AcquireNextFrame(
            cap->dupl,
            cap->has_last ? 16 : 250,
            &frame_info,
            &desktop_res
        );
        if (SUCCEEDED(hr) && desktop_res) {
            if (frame_info.LastPresentTime.QuadPart == 0) {
                /* Pointer-only update: the desktop texture carries no image (it reads as
                 * black on an idle virtual display). Keep the last real frame instead. */
                IDXGIResource_Release(desktop_res);
                desktop_res = NULL;
                IDXGIOutputDuplication_ReleaseFrame(cap->dupl);
                if (cap->has_last && cap->last_w == w && cap->last_h == h && cap->last_bgra) {
                    memcpy(dst_bgra, cap->last_bgra, needed);
                    return 1;
                }
                if (po_win32_grab_gdi(cap, dst_bgra, dst_cap, out_width, out_height) == 1) {
                    po_win32_store_last(cap, dst_bgra, *out_width, *out_height);
                    return 1;
                }
                return 0;
            }
            ID3D11Texture2D *tex = NULL;
            hr = IDXGIResource_QueryInterface(desktop_res, &PO_IID_ID3D11Texture2D, (void **)&tex);
            IDXGIResource_Release(desktop_res);
            desktop_res = NULL;
            if (SUCCEEDED(hr) && tex) {
                D3D11_MAPPED_SUBRESOURCE mapped;
                ID3D11DeviceContext_CopyResource(
                    cap->d3d_context,
                    (ID3D11Resource *)cap->staging,
                    (ID3D11Resource *)tex
                );
                ID3D11Texture2D_Release(tex);
                memset(&mapped, 0, sizeof(mapped));
                hr = ID3D11DeviceContext_Map(
                    cap->d3d_context,
                    (ID3D11Resource *)cap->staging,
                    0,
                    D3D11_MAP_READ,
                    0,
                    &mapped
                );
                if (SUCCEEDED(hr) && mapped.pData) {
                    const uint8_t *src = (const uint8_t *)mapped.pData;
                    for (int y = 0; y < h; y++) {
                        uint8_t *row_dst = dst_bgra + (size_t)y * (size_t)w * 4;
                        memcpy(row_dst, src + (size_t)y * (size_t)mapped.RowPitch, (size_t)w * 4);
                        for (int x = 0; x < w; x++) {
                            row_dst[x * 4 + 3] = 0xff;
                        }
                    }
                    ID3D11DeviceContext_Unmap(cap->d3d_context, (ID3D11Resource *)cap->staging, 0);
                    IDXGIOutputDuplication_ReleaseFrame(cap->dupl);
                    po_win32_store_last(cap, dst_bgra, w, h);
                    return 1;
                }
            }
            IDXGIOutputDuplication_ReleaseFrame(cap->dupl);
        } else if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
            if (cap->has_last && cap->last_w == w && cap->last_h == h && cap->last_bgra) {
                memcpy(dst_bgra, cap->last_bgra, needed);
                return 1;
            }
            /* Desktop is completely static before first DXGI damage: snapshot once via GDI. */
            if (po_win32_grab_gdi(cap, dst_bgra, dst_cap, out_width, out_height) == 1) {
                po_win32_store_last(cap, dst_bgra, *out_width, *out_height);
                return 1;
            }
        } else if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_INVALID_CALL) {
            /* Mode switch or desktop switch: try reinit DXGI once, else fall back to GDI. */
            if (!po_win32_init_dxgi(cap)) {
                return po_win32_grab_gdi(cap, dst_bgra, dst_cap, out_width, out_height);
            }
            if (cap->has_last && cap->last_w == cap->dxgi_w && cap->last_h == cap->dxgi_h &&
                cap->last_bgra && dst_cap >= (size_t)cap->last_w * (size_t)cap->last_h * 4) {
                *out_width = cap->last_w;
                *out_height = cap->last_h;
                memcpy(dst_bgra, cap->last_bgra, (size_t)cap->last_w * (size_t)cap->last_h * 4);
                return 1;
            }
            return po_win32_grab_gdi(cap, dst_bgra, dst_cap, out_width, out_height);
        } else {
            /* Unexpected DXGI failure: degrade cleanly to GDI BitBlt. */
            po_win32_release_dxgi(cap);
        }
    }

    return po_win32_grab_gdi(cap, dst_bgra, dst_cap, out_width, out_height);
}

void po_win32_close(PoWin32Capture *cap) {
    if (!cap) return;
    po_win32_release_dxgi(cap);
    po_win32_release_gdi(cap);
    if (cap->last_bgra) {
        free(cap->last_bgra);
        cap->last_bgra = NULL;
    }
    free(cap);
}

/* ---------------- Win32 SendInput / Display Resize ---------------- */

typedef struct {
    PoMonitor monitor;
    uint8_t prev_mask;
    int mod_ctrl;
    int mod_alt;
    int mod_meta;
} PoWin32Input;

PoWin32Input *po_win32_input_open(const char *display_name) {
    SetProcessDPIAware();
    PoWin32Input *inp = (PoWin32Input *)calloc(1, sizeof(PoWin32Input));
    if (inp && !po_select(&inp->monitor, display_name)) {
        free(inp);
        return NULL;
    }
    return inp;
}

void po_win32_pointer(PoWin32Input *inp, uint8_t mask, int x, int y) {
    int cx, cy;
    LONG nx, ny;
    INPUT events[10];
    UINT count = 0;
    uint8_t diff;

    if (!inp || !po_current(&inp->monitor)) return;
    RECT bounds = inp->monitor.bounds;
    if (x < 0 || y < 0 || x >= bounds.right - bounds.left || y >= bounds.bottom - bounds.top) return;
    x += bounds.left - GetSystemMetrics(SM_XVIRTUALSCREEN);
    y += bounds.top - GetSystemMetrics(SM_YVIRTUALSCREEN);
    cx = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    cy = GetSystemMetrics(SM_CYVIRTUALSCREEN);

    nx = (cx > 1) ? (LONG)(((int64_t)x * 65535 + (cx - 1) / 2) / (cx - 1)) : 0;
    ny = (cy > 1) ? (LONG)(((int64_t)y * 65535 + (cy - 1) / 2) / (cy - 1)) : 0;

    memset(events, 0, sizeof(events));
    events[count].type = INPUT_MOUSE;
    events[count].mi.dx = nx;
    events[count].mi.dy = ny;
    events[count].mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    count++;

    diff = inp->prev_mask ^ mask;

    /* Bit 0: left button */
    if (diff & 0x01) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = (mask & 0x01) ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        count++;
    }
    /* Bit 1: middle button */
    if (diff & 0x02) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = (mask & 0x02) ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        count++;
    }
    /* Bit 2: right button */
    if (diff & 0x04) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = (mask & 0x04) ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        count++;
    }
    /* Bit 3: wheel up (emit on press) */
    if ((diff & 0x08) && (mask & 0x08)) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = MOUSEEVENTF_WHEEL;
        events[count].mi.mouseData = (DWORD)WHEEL_DELTA;
        count++;
    }
    /* Bit 4: wheel down */
    if ((diff & 0x10) && (mask & 0x10)) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = MOUSEEVENTF_WHEEL;
        events[count].mi.mouseData = (DWORD)(-WHEEL_DELTA);
        count++;
    }
    /* Bit 5: horizontal wheel left */
    if ((diff & 0x20) && (mask & 0x20)) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = MOUSEEVENTF_HWHEEL;
        events[count].mi.mouseData = (DWORD)(-WHEEL_DELTA);
        count++;
    }
    /* Bit 6: horizontal wheel right */
    if ((diff & 0x40) && (mask & 0x40)) {
        events[count].type = INPUT_MOUSE;
        events[count].mi.dwFlags = MOUSEEVENTF_HWHEEL;
        events[count].mi.mouseData = (DWORD)WHEEL_DELTA;
        count++;
    }

    SendInput(count, events, sizeof(INPUT));
    inp->prev_mask = mask;
}

static WORD po_keysym_to_vk(uint32_t keysym, int *is_extended) {
    *is_extended = 0;
    switch (keysym) {
        case 0xff08: return VK_BACK;
        case 0xff09: return VK_TAB;
        case 0xff0d: return VK_RETURN;
        case 0xff13: return VK_PAUSE;
        case 0xff14: return VK_SCROLL;
        case 0xff1b: return VK_ESCAPE;
        case 0xffff: *is_extended = 1; return VK_DELETE;
        case 0xff50: *is_extended = 1; return VK_HOME;
        case 0xff51: *is_extended = 1; return VK_LEFT;
        case 0xff52: *is_extended = 1; return VK_UP;
        case 0xff53: *is_extended = 1; return VK_RIGHT;
        case 0xff54: *is_extended = 1; return VK_DOWN;
        case 0xff55: *is_extended = 1; return VK_PRIOR;
        case 0xff56: *is_extended = 1; return VK_NEXT;
        case 0xff57: *is_extended = 1; return VK_END;
        case 0xff61: *is_extended = 1; return VK_SNAPSHOT;
        case 0xff63: *is_extended = 1; return VK_INSERT;
        case 0xff67: *is_extended = 1; return VK_APPS;
        case 0xffbe: return VK_F1;
        case 0xffbf: return VK_F2;
        case 0xffc0: return VK_F3;
        case 0xffc1: return VK_F4;
        case 0xffc2: return VK_F5;
        case 0xffc3: return VK_F6;
        case 0xffc4: return VK_F7;
        case 0xffc5: return VK_F8;
        case 0xffc6: return VK_F9;
        case 0xffc7: return VK_F10;
        case 0xffc8: return VK_F11;
        case 0xffc9: return VK_F12;
        case 0xffe1: return VK_LSHIFT;
        case 0xffe2: return VK_RSHIFT;
        case 0xffe3: return VK_LCONTROL;
        case 0xffe4: *is_extended = 1; return VK_RCONTROL;
        case 0xffe5: return VK_CAPITAL;
        case 0xffe9: return VK_LMENU;
        case 0xffea: *is_extended = 1; return VK_RMENU;
        case 0xffeb: *is_extended = 1; return VK_LWIN;
        case 0xffec: *is_extended = 1; return VK_RWIN;
        case 0xff7f: *is_extended = 1; return VK_NUMLOCK;
        case 0xff8d: *is_extended = 1; return VK_RETURN;
        default: return 0;
    }
}

void po_win32_key(PoWin32Input *inp, uint32_t keysym, int down) {
    INPUT ev;
    int ext = 0;
    WORD vk;

    if (!inp || !po_current(&inp->monitor)) return;
    memset(&ev, 0, sizeof(ev));
    ev.type = INPUT_KEYBOARD;

    vk = po_keysym_to_vk(keysym, &ext);
    if (vk != 0) {
        if (vk == VK_LCONTROL || vk == VK_RCONTROL) inp->mod_ctrl = down ? 1 : 0;
        if (vk == VK_LMENU || vk == VK_RMENU) inp->mod_alt = down ? 1 : 0;
        if (vk == VK_LWIN || vk == VK_RWIN) inp->mod_meta = down ? 1 : 0;
        ev.ki.wVk = vk;
        ev.ki.wScan = (WORD)MapVirtualKeyW(vk, MAPVK_VK_TO_VSC);
        ev.ki.dwFlags = (ext ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
        SendInput(1, &ev, sizeof(INPUT));
        return;
    }

    /* Map printable ASCII or Unicode keysyms (0x01000000 | codepoint). */
    uint32_t cp = 0;
    if (keysym >= 0x0020 && keysym <= 0x007e) {
        cp = keysym;
    } else if (keysym >= 0x01000000 && keysym <= 0x0110ffff) {
        cp = keysym & 0x00ffffff;
    }
    if (cp == 0 || cp > 0xffff) return;

    /* When Ctrl/Alt/Win shortcut modifier is held, translate via VkKeyScanW so
     * shortcuts like Ctrl+C / Ctrl+V / Alt+F4 trigger properly on Windows. */
    if (inp->mod_ctrl || inp->mod_alt || inp->mod_meta) {
        SHORT vk_pair = VkKeyScanW((WCHAR)cp);
        if (vk_pair != -1) {
            WORD shortcut_vk = (WORD)(vk_pair & 0xff);
            ev.ki.wVk = shortcut_vk;
            ev.ki.wScan = (WORD)MapVirtualKeyW(shortcut_vk, MAPVK_VK_TO_VSC);
            ev.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
            SendInput(1, &ev, sizeof(INPUT));
            return;
        }
    }

    ev.ki.wVk = 0;
    ev.ki.wScan = (WORD)cp;
    ev.ki.dwFlags = KEYEVENTF_UNICODE | (down ? 0 : KEYEVENTF_KEYUP);
    SendInput(1, &ev, sizeof(INPUT));
}

void po_win32_resize(int w, int h) {
    DEVMODEW dm;
    if (w < 320 || h < 240 || w > 4096 || h > 4096) return;
    memset(&dm, 0, sizeof(dm));
    dm.dmSize = sizeof(dm);
    if (!EnumDisplaySettingsW(NULL, ENUM_CURRENT_SETTINGS, &dm)) {
        return;
    }
    dm.dmPelsWidth = (DWORD)(w & ~1);
    dm.dmPelsHeight = (DWORD)(h & ~1);
    dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
    ChangeDisplaySettingsExW(NULL, &dm, NULL, CDS_UPDATEREGISTRY, NULL);
}

int po_win32_get_cursor_pos(int *out_x, int *out_y) {
    POINT pt;
    if (!out_x || !out_y) return 0;
    SetProcessDPIAware();
    if (!GetCursorPos(&pt)) return 0;
    *out_x = (int)pt.x;
    *out_y = (int)pt.y;
    return 1;
}

void po_win32_input_close(PoWin32Input *inp) {
    if (inp) free(inp);
}
