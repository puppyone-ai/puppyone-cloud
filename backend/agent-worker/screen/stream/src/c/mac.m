#include <ctype.h>
// The helper owns a single ScreenCaptureKit stream in the console user session.
// Absolute pointer coordinates are in video pixels. Quartz consumes desktop points.
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>

static BOOL available(void) {
    NSDictionary *state = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return state && [state[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] &&
           ![state[@"CGSSessionScreenIsLocked"] boolValue] && CGPreflightScreenCaptureAccess();
}
int po_access(int control, int ask) {
    @autoreleasepool {
        if (ask && !CGPreflightScreenCaptureAccess())
            CGRequestScreenCaptureAccess();
        if (control && !AXIsProcessTrusted()) {
            if (ask)
                AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)
                                                  @{(__bridge NSString *)kAXTrustedCheckOptionPrompt : @YES});
            return 0;
        }
        return available();
    }
}
int po_displays(uint32_t *out) {
    uint32_t count = 0;
    return po_access(0, 0) && !CGGetActiveDisplayList(32, out, &count) ? count : 0;
}
@interface POScreen : NSObject <SCStreamOutput, SCStreamDelegate>
@property(strong) SCStream *stream;
// Keep only the latest complete IOSurface. Read frame and sequence
// together under the same lock; the encoder holds its own short-lived retain.
@property(strong) id frame;
@property uint64_t sequence;
@property(strong) dispatch_semaphore_t changed;
@property(atomic) BOOL pending;
@property(atomic) BOOL failed;
@property(atomic) BOOL ready;
@property uint32_t display;
@property size_t width, height;
@property uint32_t limit;
@end
@implementation POScreen
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    self.failed = YES;
}
- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sample
                   ofType:(SCStreamOutputType)type {
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    if (!image || !CMSampleBufferIsValid(sample))
        return;
    NSArray *a = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if ([a.firstObject[SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete)
        return;
    size_t w = self.width, h = self.height;
    if (CVPixelBufferGetWidth(image) != w || CVPixelBufferGetHeight(image) != h) {
        self.failed = YES;
        return;
    }
    @synchronized(self) {
        self.frame = (__bridge id)image;
        self.sequence++;
        if (!self.pending) {
            self.pending = YES;
            dispatch_semaphore_signal(self.changed);
        }
    }
}
@end
// CGDisplayPixelsWide may be the *logical* width (e.g. 1512 on a
// 3024-pixel Retina panel). Ask ScreenCaptureKit to scale the backing
// pixels exactly once. Keep the negotiated bound for CPU-only receivers.
bool po_mac_video_size(uint32_t pixels_w, uint32_t pixels_h, uint32_t limit, uint32_t *w, uint32_t *h) {
    uint32_t side = MAX(pixels_w, pixels_h);
    if (!w || !h || !side)
        return false;
    limit = MIN(side, limit);
    *w = (uint32_t)((uint64_t)pixels_w * limit / side) & ~1u;
    *h = (uint32_t)((uint64_t)pixels_h * limit / side) & ~1u;
    return *w >= 16 && *h >= 16;
}

static bool videoSize(uint32_t display, uint32_t limit, uint32_t *w, uint32_t *h) {
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (!mode)
        return false;
    uint32_t width = (uint32_t)CGDisplayModeGetPixelWidth(mode);
    uint32_t height = (uint32_t)CGDisplayModeGetPixelHeight(mode);
    CGDisplayModeRelease(mode);
    // A rotated display can expose an unrotated mode. Use the orientation
    // of the desktop bounds used by both SCK and Quartz pointer events.
    CGRect bounds = CGDisplayBounds(display);
    if ((bounds.size.width > bounds.size.height) != (width > height))
        return po_mac_video_size(height, width, limit, w, h);
    return po_mac_video_size(width, height, limit, w, h);
}

bool po_changed(void *handle, int timeout_ms) {
    @autoreleasepool {
        POScreen *cap = (__bridge POScreen *)handle;
        if (dispatch_semaphore_wait(cap.changed,
                                    dispatch_time(DISPATCH_TIME_NOW, timeout_ms * NSEC_PER_MSEC)))
            return false;
        @synchronized(cap) {
            cap.pending = NO;
        }
        return true;
    }
}
void *po_capture(uint32_t display, uint32_t limit, uint32_t fps, uint32_t *w, uint32_t *h) {
    @autoreleasepool {
        if (!available() || !CGDisplayIsActive(display))
            return NULL;
        POScreen *cap = [POScreen new];
        cap.display = display;
        cap.limit = limit;
        cap.changed = dispatch_semaphore_create(0);
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [SCShareableContent
            getShareableContentExcludingDesktopWindows:NO
                                   onScreenWindowsOnly:YES
                                     completionHandler:^(SCShareableContent *content, NSError *error) {
                                       (void)error;
                                       for (SCDisplay *d in content.displays)
                                           if (d.displayID == display) {
                                               SCStreamConfiguration *cfg = [SCStreamConfiguration new];
                                               uint32_t width, height;
                                               if (!videoSize(display, limit, &width, &height))
                                                   break;
                                               cfg.width = cap.width = width;
                                               cfg.height = cap.height = height;
                                               if (@available(macOS 14.0, *))
                                                   cfg.captureResolution = SCCaptureResolutionBest;
                                               cfg.pixelFormat = kCVPixelFormatType_32BGRA;
                                               cfg.colorSpaceName = kCGColorSpaceSRGB;
                                               cfg.showsCursor = YES;
                                               cfg.queueDepth = 3;
                                               cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
                                               SCContentFilter *filter =
                                                   [[SCContentFilter alloc] initWithDisplay:d
                                                                           excludingWindows:@[]];
                                               cap.stream = [[SCStream alloc] initWithFilter:filter
                                                                               configuration:cfg
                                                                                    delegate:cap];
                                               NSError *e = nil;
                                               if (![cap.stream addStreamOutput:cap
                                                                           type:SCStreamOutputTypeScreen
                                                             sampleHandlerQueue:dispatch_queue_create(
                                                                                    "puppyone.frames",
                                                                                    DISPATCH_QUEUE_SERIAL)
                                                                          error:&e])
                                                   break;
                                               [cap.stream startCaptureWithCompletionHandler:^(NSError *err) {
                                                 cap.ready = !err;
                                                 dispatch_semaphore_signal(done);
                                               }];
                                               return;
                                           }
                                       dispatch_semaphore_signal(done);
                                     }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) || !cap.ready)
            return NULL;
        *w = (uint32_t)cap.width;
        *h = (uint32_t)cap.height;
        return (__bridge_retained void *)cap;
    }
}
int po_frame(void *handle, CVPixelBufferRef *out, uint64_t *sequence) {
    @autoreleasepool {
        POScreen *cap = (__bridge POScreen *)handle;
        uint32_t width, height;
        if (cap.failed || !CGDisplayIsActive(cap.display) || !available() ||
            !videoSize(cap.display, cap.limit, &width, &height) || cap.width != width || cap.height != height)
            return -1;
        @synchronized(cap) {
            if (!cap.frame)
                return 0;
            *out = CVPixelBufferRetain((__bridge CVPixelBufferRef)cap.frame);
            *sequence = cap.sequence;
        }
        return 1;
    }
}
void po_frame_release(CVPixelBufferRef pixel) {
    CVPixelBufferRelease(pixel);
}
void po_capture_end(void *handle) {
    @autoreleasepool {
        POScreen *cap = CFBridgingRelease(handle);
        [cap.stream stopCaptureWithCompletionHandler:nil];
        cap.stream = nil;
    }
}
// Video pixels are local to the active encoder. Quartz points are global,
// including negative origins on displays to the left of the main screen.
bool po_mac_pointer_location(uint32_t w, uint32_t h, int x, int y, double left, double top,
                             double width, double height, double *px, double *py) {
    if (!px || !py || width < 1 || height < 1 || x < 0 || y < 0 || (uint32_t)x >= w || (uint32_t)y >= h)
        return false;
    *px = left + MIN(width - 1, x * width / w);
    *py = top + MIN(height - 1, y * height / h);
    return true;
}
void po_pointer(uint32_t display, uint8_t old, uint8_t mask, int x, int y, uint32_t w, uint32_t h) {
    if (!po_access(1, 0) || !CGDisplayIsActive(display))
        return;
    CGRect b = CGDisplayBounds(display);
    CGPoint p;
    if (!po_mac_pointer_location(w, h, x, y, b.origin.x, b.origin.y, b.size.width, b.size.height, &p.x, &p.y))
        return;
    int bits[] = {1, 4, 2};
    CGEventType down[] = {kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown};
    CGEventType up[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp};
    CGEventType drag[] = {kCGEventLeftMouseDragged, kCGEventRightMouseDragged, kCGEventOtherMouseDragged};
    int held = mask & 1 ? 0 : mask & 4 ? 1 : 2;
    if (!((old ^ mask) & 7)) {
        CGEventRef e = CGEventCreateMouseEvent(NULL, (mask & 7) ? drag[held] : kCGEventMouseMoved, p, held);
        if (e) {
            CGEventPost(kCGSessionEventTap, e);
            CFRelease(e);
        }
    }
    for (int i = 0; i < 3; i++)
        if ((old ^ mask) & bits[i]) {
            CGEventRef e = CGEventCreateMouseEvent(NULL, (mask & bits[i]) ? down[i] : up[i], p, i);
            if (e) {
                CGEventPost(kCGSessionEventTap, e);
                CFRelease(e);
            }
        }
    if (mask & 120) {
        CGEventRef e = CGEventCreateScrollWheelEvent(
            NULL, kCGScrollEventUnitLine, 2, !!(mask & 8) - !!(mask & 16), !!(mask & 32) - !!(mask & 64));
        if (e) {
            CGEventPost(kCGSessionEventTap, e);
            CFRelease(e);
        }
    }
}
void po_key(uint32_t key, bool down) {
    if (!po_access(1, 0))
        return;
    static CGEventFlags flags = 0;
    int code = -1;
    CGEventFlags mod = 0;
    switch (key) {
    case 0xff0d:
        code = 36;
        break;
    case 0xff08:
        code = 51;
        break;
    case 0xff09:
        code = 48;
        break;
    case 0xff1b:
        code = 53;
        break;
    case 0xffff:
        code = 117;
        break;
    case 0xff50:
        code = 115;
        break;
    case 0xff57:
        code = 119;
        break;
    case 0xff55:
        code = 116;
        break;
    case 0xff56:
        code = 121;
        break;
    case 0xff51:
        code = 123;
        break;
    case 0xff52:
        code = 126;
        break;
    case 0xff53:
        code = 124;
        break;
    case 0xff54:
        code = 125;
        break;
    case 0xffe1:
    case 0xffe2:
        code = 56;
        mod = kCGEventFlagMaskShift;
        break;
    case 0xffe3:
    case 0xffe4:
        code = 59;
        mod = kCGEventFlagMaskControl;
        break;
    case 0xffe9:
    case 0xffea:
        code = 58;
        mod = kCGEventFlagMaskAlternate;
        break;
    case 0xffe7:
    case 0xffe8:
    case 0xffeb:
    case 0xffec:
        code = 55;
        mod = kCGEventFlagMaskCommand;
        break;
    }
    const char *keys = "asdfhgzxcv bqwerty123465=97-80]ou[ip\rlj'k;\\,/nm.\t `";
    if (key >= 32 && key < 127) {
        const char *k = strchr(keys, tolower(key));
        if (k)
            code = key == 32 ? 49 : (int)(k - keys);
    }
    if (mod) {
        if (down)
            flags |= mod;
        else
            flags &= ~mod;
    }
    if (code < 0 && (key >= 0xff00 && key <= 0xffff))
        return;
    CGEventRef ev = CGEventCreateKeyboardEvent(NULL, MAX(0, code), down);
    if (!ev)
        return;
    CGEventSetFlags(ev, flags);
    if (!mod && !(flags & ~kCGEventFlagMaskShift) && ((key >= 32 && key <= 255) || (key >> 24) == 1)) {
        UTF32Char cp = key & 0xffffff;
        UniChar text[2];
        CFIndex n = 1;
        if (cp > 0x10ffff) {
            CFRelease(ev);
            return;
        }
        if (cp > 65535) {
            CFStringGetSurrogatePairForLongCharacter(cp, text);
            n = 2;
        } else
            text[0] = cp;
        CGEventKeyboardSetUnicodeString(ev, n, text);
    }
    CGEventPost(kCGSessionEventTap, ev);
    CFRelease(ev);
}

static bool property(VTCompressionSessionRef enc, CFStringRef key, int value) {
    CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &value);
    if (!n)
        return false;
    OSStatus result = VTSessionSetProperty(enc, key, n);
    CFRelease(n);
    return result == noErr;
}
bool po_bitrate(VTCompressionSessionRef enc, int kbps) {
    @autoreleasepool {
        if (!property(enc, kVTCompressionPropertyKey_AverageBitRate, kbps * 1000))
            return false;
        // AverageBitRate alone lets scene changes overrun a recovering link.
        // Permit a 40% burst over one second (kbps * 1000 / 8 * 1.4 bytes).
        // Older encoders can reject this optional limit and keep the average.
        VTSessionSetProperty(enc, kVTCompressionPropertyKey_DataRateLimits,
                             (__bridge CFArrayRef)@[ @(kbps * 175), @1 ]);
        return true;
    }
}
VTCompressionSessionRef po_encoder(int width, int height, int fps, int kbps) {
    VTCompressionSessionRef enc = NULL;
    if (VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_H264, NULL, NULL, NULL, NULL, NULL,
                                   &enc))
        return NULL;
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_ProfileLevel,
                         kVTProfileLevel_H264_Baseline_AutoLevel);
    // Signal the SDR desktop colors to downstream players. The actual
    // BGRA conversion matrix is chosen separately on each input buffer.
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB);
    VTSessionSetProperty(enc, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_601_4);
    property(enc, kVTCompressionPropertyKey_ExpectedFrameRate, fps);
    // Screen sessions are single-viewer and do not seek. Request an IDR
    // for startup, geometry changes and decoder feedback, not on a timer.
    property(enc, kVTCompressionPropertyKey_MaxKeyFrameInterval, INT32_MAX);
    if (!po_bitrate(enc, kbps) || VTCompressionSessionPrepareToEncodeFrames(enc)) {
        VTCompressionSessionInvalidate(enc);
        CFRelease(enc);
        return NULL;
    }
    return enc;
}
void po_encoder_end(VTCompressionSessionRef enc) {
    VTCompressionSessionInvalidate(enc);
    CFRelease(enc);
}
static NSData *annexB(CMSampleBufferRef sample) {
    NSMutableData *out = [NSMutableData data];
    const uint8_t sep[] = {0, 0, 0, 1};
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
    NSArray *a = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (![a.firstObject[(__bridge NSString *)kCMSampleAttachmentKey_NotSync] boolValue]) {
        size_t count = 0;
        if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &count, NULL))
            return nil;
        for (size_t i = 0; i < count; i++) {
            const uint8_t *bytes;
            size_t len;
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &bytes, &len, NULL, NULL))
                return nil;
            [out appendBytes:sep length:4];
            [out appendBytes:bytes length:len];
        }
    }
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    if (!block)
        return nil;
    size_t len = CMBlockBufferGetDataLength(block);
    // Length-prefixed AVCC and Annex B both use four bytes here. Copy the
    // compressed payload once, including fragmented CMBlockBuffers, then
    // replace the validated lengths in place without a second full buffer.
    size_t prefix = out.length;
    if (!len || len > SIZE_MAX - prefix)
        return nil;
    out.length = prefix + len;
    uint8_t *data = (uint8_t *)out.mutableBytes + prefix;
    if (CMBlockBufferCopyDataBytes(block, 0, len, data))
        return nil;
    for (size_t i = 0; i < len;) {
        if (len - i < 4)
            return nil;
        uint32_t n;
        memcpy(&n, data + i, 4);
        n = CFSwapInt32BigToHost(n);
        if (!n || n > len - i - 4)
            return nil;
        memcpy(data + i, sep, 4);
        i += 4 + (size_t)n;
    }
    return out;
}
int po_encode(VTCompressionSessionRef enc, CVPixelBufferRef screen, const uint8_t *data, int w, int h,
              int fps, int64_t index, int force, void *out, size_t cap,
              bool (*emit)(void *, const uint8_t *, size_t)) {
    @autoreleasepool {
        CVPixelBufferRef pixel = screen;
        if (pixel) {
            if (CVPixelBufferGetWidth(pixel) != (size_t)w || CVPixelBufferGetHeight(pixel) != (size_t)h ||
                CVPixelBufferGetPixelFormatType(pixel) != kCVPixelFormatType_32BGRA)
                return -1;
        } else {
            // Only synthetic frames arrive as BGRA bytes. Production capture
            // passes the ScreenCaptureKit surface directly to VideoToolbox.
            if (!data || CVPixelBufferCreate(NULL, w, h, kCVPixelFormatType_32BGRA, NULL, &pixel))
                return -1;
            if (CVPixelBufferLockBaseAddress(pixel, 0)) {
                CVPixelBufferRelease(pixel);
                return -1;
            }
            for (int y = 0; y < h; y++)
                memcpy((uint8_t *)CVPixelBufferGetBaseAddress(pixel) + y * CVPixelBufferGetBytesPerRow(pixel),
                       data + (size_t)y * w * 4, w * 4);
            CVPixelBufferUnlockBaseAddress(pixel, 0);
        }
        // Setting only the session properties changes the output tags but
        // can leave the BGRA converter on its default BT.709 matrix.
        CVBufferSetAttachment(pixel, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2,
                              kCVAttachmentMode_ShouldPropagate);
        CVBufferSetAttachment(pixel, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB,
                              kCVAttachmentMode_ShouldPropagate);
        CVBufferSetAttachment(pixel, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_601_4,
                              kCVAttachmentMode_ShouldPropagate);
        CFDictionaryRef opts = force
                                   ? (__bridge CFDictionaryRef)
                                         @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES}
                                   : NULL;
        __block NSData *result = nil;
        __block bool dropped = false;
        OSStatus rc = VTCompressionSessionEncodeFrameWithOutputHandler(
            enc, pixel, CMTimeMake(index, fps), CMTimeMake(1, fps), opts, NULL,
            ^(OSStatus err, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
              dropped = !err && (flags & kVTEncodeInfo_FrameDropped);
              @autoreleasepool {
                  if (!err && sample)
                      result = annexB(sample);
              }
            });
        if (!screen)
            CVPixelBufferRelease(pixel);
        if (rc || VTCompressionSessionCompleteFrames(enc, kCMTimeInvalid))
            return -1;
        if (dropped)
            return 0;
        if (!result.length || result.length > cap || result.length > INT_MAX ||
            !emit || !emit(out, result.bytes, result.length))
            return -1;
        return (int)result.length;
    }
}
