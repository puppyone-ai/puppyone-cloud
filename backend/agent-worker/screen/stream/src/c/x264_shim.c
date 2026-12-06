/* Minimal ABI-safe C wrapper over Debian Bookworm libx264 (/usr/include/x264.h).
 * Encodes BT.601 Full-Range I420 frames into ultra-low-latency Annex-B H.264
 * Constrained Baseline NALUs (zero B-frames, SPS/PPS repeated on every IDR). */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <x264.h>

typedef struct {
    x264_t *handle;
    x264_picture_t pic_in;
    x264_picture_t pic_out;
    int width;
    int height;
    int fps;
    int bitrate_kbps;
    int64_t pts;
    uint8_t *out_buf;
    size_t out_cap;
} PoX264Encoder;

PoX264Encoder *po_x264_open(int width, int height, int fps, int bitrate_kbps) {
    if (width <= 0 || height <= 0 || (width & 1) || (height & 1)) {
        return NULL;
    }
    if (fps <= 0) fps = 30;
    if (bitrate_kbps < 200) bitrate_kbps = 1500;

    x264_param_t param;
    if (x264_param_default_preset(&param, "ultrafast", "zerolatency") < 0) {
        return NULL;
    }

    param.i_csp = X264_CSP_I420;
    param.i_width = width;
    param.i_height = height;
    param.i_fps_num = (uint32_t)fps;
    param.i_fps_den = 1;
    param.i_keyint_max = fps * 2;
    param.i_keyint_min = fps / 2;
    param.i_bframe = 0;
    param.b_repeat_headers = 1;
    param.b_annexb = 1;
    param.b_intra_refresh = 0;
    param.i_threads = 2;
    param.b_sliced_threads = 1;

    /* Match GPUI Metal surface_fragment BT.601 Full-Range NV12 shader matrix. */
    param.vui.b_fullrange = 1;
    param.vui.i_colmatrix = 5; /* bt470bg / BT.601 */
    param.vui.i_colorprim = 5;
    param.vui.i_transfer = 6;

    param.rc.i_rc_method = X264_RC_ABR;
    param.rc.i_bitrate = bitrate_kbps;
    param.rc.i_vbv_max_bitrate = bitrate_kbps + (bitrate_kbps / 2);
    param.rc.i_vbv_buffer_size = bitrate_kbps;
    param.rc.i_qp_min = 16;
    param.rc.i_qp_max = 38;

    if (x264_param_apply_profile(&param, "baseline") < 0) {
        return NULL;
    }

    x264_t *handle = x264_encoder_open(&param);
    if (!handle) {
        return NULL;
    }

    PoX264Encoder *enc = (PoX264Encoder *)calloc(1, sizeof(PoX264Encoder));
    if (!enc) {
        x264_encoder_close(handle);
        return NULL;
    }
    enc->handle = handle;
    enc->width = width;
    enc->height = height;
    enc->fps = fps;
    enc->bitrate_kbps = bitrate_kbps;

    if (x264_picture_alloc(&enc->pic_in, X264_CSP_I420, width, height) < 0) {
        x264_encoder_close(handle);
        free(enc);
        return NULL;
    }
    return enc;
}

int po_x264_encode(
    PoX264Encoder *enc,
    const uint8_t *y_plane,
    const uint8_t *u_plane,
    const uint8_t *v_plane,
    int force_idr,
    const uint8_t **out_ptr,
    size_t *out_len
) {
    if (!enc || !y_plane || !u_plane || !v_plane || !out_ptr || !out_len) {
        return -1;
    }

    int w = enc->width;
    int h = enc->height;
    int uv_w = w / 2;
    int uv_h = h / 2;

    for (int row = 0; row < h; row++) {
        memcpy(enc->pic_in.img.plane[0] + (size_t)row * enc->pic_in.img.i_stride[0],
               y_plane + (size_t)row * w, (size_t)w);
    }
    for (int row = 0; row < uv_h; row++) {
        memcpy(enc->pic_in.img.plane[1] + (size_t)row * enc->pic_in.img.i_stride[1],
               u_plane + (size_t)row * uv_w, (size_t)uv_w);
        memcpy(enc->pic_in.img.plane[2] + (size_t)row * enc->pic_in.img.i_stride[2],
               v_plane + (size_t)row * uv_w, (size_t)uv_w);
    }

    enc->pic_in.i_pts = enc->pts++;
    enc->pic_in.i_type = force_idr ? X264_TYPE_IDR : X264_TYPE_AUTO;

    x264_nal_t *nals = NULL;
    int num_nals = 0;
    int frame_size = x264_encoder_encode(enc->handle, &nals, &num_nals, &enc->pic_in, &enc->pic_out);
    if (frame_size < 0) {
        return -1;
    }
    if (frame_size == 0 || num_nals == 0) {
        *out_ptr = NULL;
        *out_len = 0;
        return 0;
    }

    size_t total = 0;
    for (int i = 0; i < num_nals; i++) {
        total += (size_t)nals[i].i_payload;
    }
    if (total > enc->out_cap) {
        uint8_t *next = (uint8_t *)realloc(enc->out_buf, total);
        if (!next) {
            return -1;
        }
        enc->out_buf = next;
        enc->out_cap = total;
    }
    size_t offset = 0;
    for (int i = 0; i < num_nals; i++) {
        memcpy(enc->out_buf + offset, nals[i].p_payload, (size_t)nals[i].i_payload);
        offset += (size_t)nals[i].i_payload;
    }

    *out_ptr = enc->out_buf;
    *out_len = total;
    return 1;
}

void po_x264_close(PoX264Encoder *enc) {
    if (!enc) return;
    x264_picture_clean(&enc->pic_in);
    if (enc->handle) {
        x264_encoder_close(enc->handle);
    }
    free(enc->out_buf);
    free(enc);
}
