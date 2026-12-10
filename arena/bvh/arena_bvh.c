/*
 * ReKart Arena — Freestanding C11 + WASM SIMD128 BVH Batch Ray & Heightfield Accelerator
 *
 * Compiled via `node arena/bvh/build.mjs` (`zig cc -target wasm32-freestanding -msimd128 -O3`).
 * Zero external dependencies; deterministic IEEE-754 float32 math matching
 * `WebClient/public/engine/arena-world-geometry.js`.
 */

#include <stdint.h>
#include <stddef.h>
#include <wasm_simd128.h>

#define BVH_LEAF_MAX_TRIS 8
#define BVH_MAX_DEPTH 48
#define RAY_FLAG_BACKFACE_CULL 1u
#define RAY_FLAG_VERTICAL_GATE 2u
#define VERTICAL_GATE_COS_MIN 0.65f
#define MAX_SKIP_MESHES 4096u

extern unsigned char __heap_base;

static uintptr_t g_heap_top = 0;

static void heap_init_if_needed(void) {
    if (g_heap_top == 0) {
        g_heap_top = ((uintptr_t)&__heap_base + 15u) & ~(uintptr_t)15u;
    }
}

static uintptr_t ensure_memory(uintptr_t end_addr) {
    size_t cur_pages = __builtin_wasm_memory_size(0);
    size_t cur_bytes = cur_pages * 65536u;
    if (end_addr > cur_bytes) {
        size_t need_bytes = end_addr - cur_bytes;
        size_t grow_pages = (need_bytes + 65535u) / 65536u;
        if (grow_pages < 16u) grow_pages = 16u;
        int32_t prev = __builtin_wasm_memory_grow(0, grow_pages);
        if (prev < 0) return 0;
    }
    return end_addr;
}

__attribute__((export_name("bvh_reset")))
void bvh_reset(void) {
    g_heap_top = ((uintptr_t)&__heap_base + 15u) & ~(uintptr_t)15u;
}

__attribute__((export_name("bvh_alloc")))
uint32_t bvh_alloc(uint32_t bytes) {
    if (bytes > 0x3FFFFFFFu) return 0;
    heap_init_if_needed();
    uintptr_t aligned = (g_heap_top + 15u) & ~(uintptr_t)15u;
    if (aligned < g_heap_top) return 0;
    uintptr_t next = aligned + (uintptr_t)bytes;
    if (next < aligned) return 0;
    if (ensure_memory(next) == 0) return 0;
    g_heap_top = next;
    return (uint32_t)aligned;
}

static inline int is_finite_f32(float x) {
    return (x - x) == 0.0f;
}

static inline float fminf_fast(float a, float b) { return a < b ? a : b; }
static inline float fmaxf_fast(float a, float b) { return a > b ? a : b; }
static inline float fabsf_fast(float x) { return __builtin_fabsf(x); }
static inline float sqrtf_fast(float x) { return __builtin_sqrtf(x); }

/* Flat BVH node (32 bytes, 16-byte aligned for SIMD loads) */
typedef struct __attribute__((aligned(16))) {
    float min_x, min_y, min_z;
    int32_t left_or_start;
    float max_x, max_y, max_z;
    int32_t right_or_neg_count; /* >= 0: right child; < 0: leaf tri count = -val */
} BvhNode;

/* Pre-packed triangle in leaf order (64 bytes, cache-line aligned) */
typedef struct __attribute__((aligned(16))) {
    float ax, ay, az, pad0;
    float e1x, e1y, e1z, pad1;
    float e2x, e2y, e2z, pad2;
    float nx, ny, nz;
    uint32_t orig_tri_idx;
} PackedTri;

static BvhNode *g_nodes = NULL;
static uint8_t *g_node_layers = NULL;
static PackedTri *g_tris = NULL;
static uint8_t *g_tri_layers = NULL;
static uint16_t *g_tri_mesh_ids = NULL;
static uint32_t g_node_count = 0;
static uint32_t g_tri_count = 0;
static uint8_t g_skip_mesh_flags[MAX_SKIP_MESHES];
static uint32_t g_has_skip_meshes = 0;

/* Scratch stack for build & traversal */
static int32_t g_build_stack[(BVH_MAX_DEPTH * 8 + 64) * 4];
static int32_t g_trav_stack[128];

__attribute__((export_name("bvh_set_skip_meshes")))
void bvh_set_skip_meshes(const uint16_t *mesh_ids, uint32_t count) {
    for (uint32_t i = 0; i < MAX_SKIP_MESHES; i += 1) {
        g_skip_mesh_flags[i] = 0;
    }
    g_has_skip_meshes = 0;
    if (!mesh_ids || count == 0) return;
    for (uint32_t i = 0; i < count; i += 1) {
        uint16_t id = mesh_ids[i];
        if (id < MAX_SKIP_MESHES) {
            g_skip_mesh_flags[id] = 1;
            g_has_skip_meshes = 1;
        }
    }
}

__attribute__((export_name("bvh_build")))
uint32_t bvh_build(
    const float *positions,
    uint32_t vert_count,
    const uint32_t *indices,
    uint32_t tri_count,
    const uint8_t *tri_layers_in,
    const uint16_t *tri_mesh_ids_in
) {
    g_node_count = 0;
    g_tri_count = 0;
    g_has_skip_meshes = 0;
    if (!positions || !indices || tri_count == 0 || vert_count == 0) return 0;

    uint32_t max_nodes = tri_count * 2u;
    if (max_nodes < 2u) max_nodes = 2u;

    /* Permanent allocations */
    BvhNode *nodes = (BvhNode *)(uintptr_t)bvh_alloc(max_nodes * (uint32_t)sizeof(BvhNode));
    uint8_t *node_layers = (uint8_t *)(uintptr_t)bvh_alloc(max_nodes);
    PackedTri *packed = (PackedTri *)(uintptr_t)bvh_alloc(tri_count * (uint32_t)sizeof(PackedTri));
    uint8_t *packed_layers = (uint8_t *)(uintptr_t)bvh_alloc(tri_count);
    uint16_t *packed_mesh_ids = (uint16_t *)(uintptr_t)bvh_alloc(tri_count * 2u);
    if (!nodes || !node_layers || !packed || !packed_layers || !packed_mesh_ids) return 0;

    /* Temporary build arrays (reclaimed after build) */
    uintptr_t scratch_mark = g_heap_top;
    float *tri_bounds = (float *)(uintptr_t)bvh_alloc(tri_count * 6u * 4u);
    float *tri_centroids = (float *)(uintptr_t)bvh_alloc(tri_count * 3u * 4u);
    uint32_t *tri_order = (uint32_t *)(uintptr_t)bvh_alloc(tri_count * 4u);
    if (!tri_bounds || !tri_centroids || !tri_order) return 0;

    for (uint32_t t = 0; t < tri_count; t += 1) {
        tri_order[t] = t;
        uint32_t v0 = indices[t * 3u];
        uint32_t v1 = indices[t * 3u + 1u];
        uint32_t v2 = indices[t * 3u + 2u];
        if (v0 >= vert_count || v1 >= vert_count || v2 >= vert_count) {
            g_heap_top = scratch_mark;
            return 0;
        }
        uint32_t i0 = v0 * 3u;
        uint32_t i1 = v1 * 3u;
        uint32_t i2 = v2 * 3u;
        float ax = positions[i0], ay = positions[i0 + 1u], az = positions[i0 + 2u];
        float bx = positions[i1], by = positions[i1 + 1u], bz = positions[i1 + 2u];
        float cx = positions[i2], cy = positions[i2 + 1u], cz = positions[i2 + 2u];

        float min_x = fminf_fast(ax, fminf_fast(bx, cx));
        float min_y = fminf_fast(ay, fminf_fast(by, cy));
        float min_z = fminf_fast(az, fminf_fast(bz, cz));
        float max_x = fmaxf_fast(ax, fmaxf_fast(bx, cx));
        float max_y = fmaxf_fast(ay, fmaxf_fast(by, cy));
        float max_z = fmaxf_fast(az, fmaxf_fast(bz, cz));

        uint32_t b = t * 6u;
        tri_bounds[b] = min_x;
        tri_bounds[b + 1u] = min_y;
        tri_bounds[b + 2u] = min_z;
        tri_bounds[b + 3u] = max_x;
        tri_bounds[b + 4u] = max_y;
        tri_bounds[b + 5u] = max_z;

        uint32_t c = t * 3u;
        tri_centroids[c] = (min_x + max_x) * 0.5f;
        tri_centroids[c + 1u] = (min_y + max_y) * 0.5f;
        tri_centroids[c + 2u] = (min_z + max_z) * 0.5f;
    }

    uint32_t node_count = 1u;
    int32_t sp = 0;
    g_build_stack[sp++] = 0;
    g_build_stack[sp++] = 0;
    g_build_stack[sp++] = (int32_t)tri_count;
    g_build_stack[sp++] = 0;

    while (sp > 0) {
        int32_t depth = g_build_stack[--sp];
        int32_t end = g_build_stack[--sp];
        int32_t start = g_build_stack[--sp];
        int32_t node_idx = g_build_stack[--sp];
        int32_t count = end - start;

        float min_x = 1e30f, min_y = 1e30f, min_z = 1e30f;
        float max_x = -1e30f, max_y = -1e30f, max_z = -1e30f;
        float cmin_x = 1e30f, cmin_y = 1e30f, cmin_z = 1e30f;
        float cmax_x = -1e30f, cmax_y = -1e30f, cmax_z = -1e30f;
        uint8_t layer_mask = 0;

        for (int32_t i = start; i < end; i += 1) {
            uint32_t t = tri_order[i];
            uint32_t b = t * 6u;
            if (tri_bounds[b] < min_x) min_x = tri_bounds[b];
            if (tri_bounds[b + 1u] < min_y) min_y = tri_bounds[b + 1u];
            if (tri_bounds[b + 2u] < min_z) min_z = tri_bounds[b + 2u];
            if (tri_bounds[b + 3u] > max_x) max_x = tri_bounds[b + 3u];
            if (tri_bounds[b + 4u] > max_y) max_y = tri_bounds[b + 4u];
            if (tri_bounds[b + 5u] > max_z) max_z = tri_bounds[b + 5u];

            uint32_t c = t * 3u;
            float cx = tri_centroids[c];
            float cy = tri_centroids[c + 1u];
            float cz = tri_centroids[c + 2u];
            if (cx < cmin_x) cmin_x = cx;
            if (cy < cmin_y) cmin_y = cy;
            if (cz < cmin_z) cmin_z = cz;
            if (cx > cmax_x) cmax_x = cx;
            if (cy > cmax_y) cmax_y = cy;
            if (cz > cmax_z) cmax_z = cz;

            layer_mask |= tri_layers_in ? tri_layers_in[t] : 1u;
        }

        nodes[node_idx].min_x = min_x;
        nodes[node_idx].min_y = min_y;
        nodes[node_idx].min_z = min_z;
        nodes[node_idx].max_x = max_x;
        nodes[node_idx].max_y = max_y;
        nodes[node_idx].max_z = max_z;
        node_layers[node_idx] = layer_mask;

        if (count <= BVH_LEAF_MAX_TRIS || depth >= BVH_MAX_DEPTH) {
            nodes[node_idx].left_or_start = start;
            nodes[node_idx].right_or_neg_count = -count;
            continue;
        }

        float ex = cmax_x - cmin_x;
        float ey = cmax_y - cmin_y;
        float ez = cmax_z - cmin_z;
        int32_t axis = 0;
        float extent = ex;
        if (ey > extent) { axis = 1; extent = ey; }
        if (ez > extent) { axis = 2; extent = ez; }

        int32_t mid = start + (count >> 1);
        if (extent > 1e-6f) {
            float pivot = (axis == 0 ? (cmin_x + cmax_x) : axis == 1 ? (cmin_y + cmax_y) : (cmin_z + cmax_z)) * 0.5f;
            int32_t left = start;
            int32_t right = end - 1;
            while (left <= right) {
                float cval = tri_centroids[tri_order[left] * 3u + (uint32_t)axis];
                if (cval < pivot) {
                    left += 1;
                } else {
                    uint32_t tmp = tri_order[left];
                    tri_order[left] = tri_order[right];
                    tri_order[right] = tmp;
                    right -= 1;
                }
            }
            if (left > start && left < end) {
                mid = left;
            }
        }

        int32_t left_idx = (int32_t)node_count;
        int32_t right_idx = (int32_t)(node_count + 1u);
        node_count += 2u;
        nodes[node_idx].left_or_start = left_idx;
        nodes[node_idx].right_or_neg_count = right_idx;

        g_build_stack[sp++] = right_idx;
        g_build_stack[sp++] = mid;
        g_build_stack[sp++] = end;
        g_build_stack[sp++] = depth + 1;

        g_build_stack[sp++] = left_idx;
        g_build_stack[sp++] = start;
        g_build_stack[sp++] = mid;
        g_build_stack[sp++] = depth + 1;
    }

    /* Pack triangles in BVH leaf order with precomputed edges & unit normals */
    for (uint32_t p = 0; p < tri_count; p += 1) {
        uint32_t t = tri_order[p];
        uint32_t i0 = indices[t * 3u] * 3u;
        uint32_t i1 = indices[t * 3u + 1u] * 3u;
        uint32_t i2 = indices[t * 3u + 2u] * 3u;
        float ax = positions[i0], ay = positions[i0 + 1u], az = positions[i0 + 2u];
        float bx = positions[i1], by = positions[i1 + 1u], bz = positions[i1 + 2u];
        float cx = positions[i2], cy = positions[i2 + 1u], cz = positions[i2 + 2u];
        float e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        float e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        float nx = e1y * e2z - e1z * e2y;
        float ny = e1z * e2x - e1x * e2z;
        float nz = e1x * e2y - e1y * e2x;
        float nlen = sqrtf_fast(nx * nx + ny * ny + nz * nz);
        if (nlen > 1e-12f) {
            float inv_n = 1.0f / nlen;
            nx *= inv_n;
            ny *= inv_n;
            nz *= inv_n;
        } else {
            nx = 0.0f;
            ny = 0.0f;
            nz = 0.0f;
        }
        packed[p].ax = ax; packed[p].ay = ay; packed[p].az = az; packed[p].pad0 = 0.0f;
        packed[p].e1x = e1x; packed[p].e1y = e1y; packed[p].e1z = e1z; packed[p].pad1 = 0.0f;
        packed[p].e2x = e2x; packed[p].e2y = e2y; packed[p].e2z = e2z; packed[p].pad2 = 0.0f;
        packed[p].nx = nx; packed[p].ny = ny; packed[p].nz = nz;
        packed[p].orig_tri_idx = t;
        packed_layers[p] = tri_layers_in ? tri_layers_in[t] : 1u;
        packed_mesh_ids[p] = tri_mesh_ids_in ? tri_mesh_ids_in[t] : 0u;
    }

    /* Reclaim temporary build scratch */
    g_heap_top = scratch_mark;

    g_nodes = nodes;
    g_node_layers = node_layers;
    g_tris = packed;
    g_tri_layers = packed_layers;
    g_tri_mesh_ids = packed_mesh_ids;
    g_node_count = node_count;
    g_tri_count = tri_count;
    return node_count;
}

static inline float ray_aabb_simd(
    v128_t v_orig,
    v128_t v_inv_dir,
    const BvhNode *node,
    float t_max
) {
    v128_t v_min = wasm_v128_load(&node->min_x);
    v128_t v_max = wasm_v128_load(&node->max_x);
    v128_t t0 = wasm_f32x4_mul(wasm_f32x4_sub(v_min, v_orig), v_inv_dir);
    v128_t t1 = wasm_f32x4_mul(wasm_f32x4_sub(v_max, v_orig), v_inv_dir);
    v128_t t_near_v = wasm_f32x4_pmin(t0, t1);
    v128_t t_far_v = wasm_f32x4_pmax(t0, t1);

    float tx0 = wasm_f32x4_extract_lane(t_near_v, 0);
    float ty0 = wasm_f32x4_extract_lane(t_near_v, 1);
    float tz0 = wasm_f32x4_extract_lane(t_near_v, 2);
    float tx1 = wasm_f32x4_extract_lane(t_far_v, 0);
    float ty1 = wasm_f32x4_extract_lane(t_far_v, 1);
    float tz1 = wasm_f32x4_extract_lane(t_far_v, 2);

    float t_near = fmaxf_fast(tx0, fmaxf_fast(ty0, tz0));
    float t_far = fminf_fast(tx1, fminf_fast(ty1, tz1));

    if (!(t_far >= 0.0f && t_near <= t_far && t_near <= t_max)) return -1.0f;
    return t_near >= 0.0f ? t_near : 0.0f;
}

static inline void cast_single_nearest(
    float ox, float oy, float oz,
    float dx, float dy, float dz,
    float max_dist,
    uint32_t flags,
    uint8_t layer_mask,
    float *out_dist,
    float *out_norm3,
    int32_t *out_tri
) {
    *out_dist = -1.0f;
    *out_tri = -1;
    if (g_node_count == 0 || !(max_dist > 0.0f) || layer_mask == 0) return;
    if (!is_finite_f32(ox) || !is_finite_f32(oy) || !is_finite_f32(oz)) return;
    if (!is_finite_f32(dx) || !is_finite_f32(dy) || !is_finite_f32(dz)) return;

    float inv_dx = fabsf_fast(dx) > 1e-12f ? (1.0f / dx) : (dx >= 0.0f ? 1e30f : -1e30f);
    float inv_dy = fabsf_fast(dy) > 1e-12f ? (1.0f / dy) : (dy >= 0.0f ? 1e30f : -1e30f);
    float inv_dz = fabsf_fast(dz) > 1e-12f ? (1.0f / dz) : (dz >= 0.0f ? 1e30f : -1e30f);

    v128_t v_orig = wasm_f32x4_make(ox, oy, oz, 0.0f);
    v128_t v_inv_dir = wasm_f32x4_make(inv_dx, inv_dy, inv_dz, 0.0f);

    uint32_t cull_backface = (flags & RAY_FLAG_BACKFACE_CULL) != 0u;
    uint32_t vertical_gate = (flags & RAY_FLAG_VERTICAL_GATE) != 0u;

    float best_dist = max_dist;
    int32_t best_tri = -1;
    float best_nx = 0.0f, best_ny = 0.0f, best_nz = 1.0f;

    int32_t sp = 0;
    if ((g_node_layers[0] & layer_mask) != 0u &&
        ray_aabb_simd(v_orig, v_inv_dir, &g_nodes[0], best_dist) >= 0.0f) {
        g_trav_stack[sp++] = 0;
    }

    while (sp > 0) {
        int32_t n_idx = g_trav_stack[--sp];
        const BvhNode *node = &g_nodes[n_idx];
        int32_t rc = node->right_or_neg_count;
        if (rc < 0) {
            int32_t start = node->left_or_start;
            int32_t end = start - rc;
            for (int32_t i = start; i < end; i += 1) {
                if ((g_tri_layers[i] & layer_mask) == 0u) continue;
                if (g_has_skip_meshes) {
                    uint16_t mid = g_tri_mesh_ids[i];
                    if (mid < MAX_SKIP_MESHES && g_skip_mesh_flags[mid]) continue;
                }
                const PackedTri *tr = &g_tris[i];
                /* Fast normal-based early outs before full Moller-Trumbore */
                if (tr->nx == 0.0f && tr->ny == 0.0f && tr->nz == 0.0f) continue;
                if (vertical_gate && fabsf_fast(tr->nz) < VERTICAL_GATE_COS_MIN) continue;
                if (cull_backface && (tr->nx * dx + tr->ny * dy + tr->nz * dz) > 0.0f) continue;

                float px = dy * tr->e2z - dz * tr->e2y;
                float py = dz * tr->e2x - dx * tr->e2z;
                float pz = dx * tr->e2y - dy * tr->e2x;
                float det = tr->e1x * px + tr->e1y * py + tr->e1z * pz;
                if (!(det <= -1e-4f || det >= 1e-4f)) continue;

                float inv_det = 1.0f / det;
                float tx = ox - tr->ax;
                float ty = oy - tr->ay;
                float tz = oz - tr->az;
                float u = (tx * px + ty * py + tz * pz) * inv_det;
                if (!(u >= 0.0f && u <= 1.0f)) continue;

                float qx = ty * tr->e1z - tz * tr->e1y;
                float qy = tz * tr->e1x - tx * tr->e1z;
                float qz = tx * tr->e1y - ty * tr->e1x;
                float v = (dx * qx + dy * qy + dz * qz) * inv_det;
                if (!(v >= 0.0f && u + v <= 1.0f)) continue;

                float dist = (tr->e2x * qx + tr->e2y * qy + tr->e2z * qz) * inv_det;
                if (!(dist >= 0.0f && dist <= best_dist)) continue;

                best_dist = dist;
                best_tri = (int32_t)tr->orig_tri_idx;
                best_nx = tr->nx;
                best_ny = tr->ny;
                best_nz = tr->nz;
            }
        } else {
            int32_t l_idx = node->left_or_start;
            int32_t r_idx = rc;
            float dl = -1.0f;
            float dr = -1.0f;
            if ((g_node_layers[l_idx] & layer_mask) != 0u) {
                dl = ray_aabb_simd(v_orig, v_inv_dir, &g_nodes[l_idx], best_dist);
            }
            if ((g_node_layers[r_idx] & layer_mask) != 0u) {
                dr = ray_aabb_simd(v_orig, v_inv_dir, &g_nodes[r_idx], best_dist);
            }
            if (dl >= 0.0f && dr >= 0.0f) {
                if (dl <= dr) {
                    g_trav_stack[sp++] = r_idx;
                    g_trav_stack[sp++] = l_idx;
                } else {
                    g_trav_stack[sp++] = l_idx;
                    g_trav_stack[sp++] = r_idx;
                }
            } else if (dl >= 0.0f) {
                g_trav_stack[sp++] = l_idx;
            } else if (dr >= 0.0f) {
                g_trav_stack[sp++] = r_idx;
            }
        }
    }

    if (best_tri >= 0) {
        *out_dist = best_dist;
        *out_tri = best_tri;
        out_norm3[0] = best_nx;
        out_norm3[1] = best_ny;
        out_norm3[2] = best_nz;
    }
}

__attribute__((export_name("bvh_cast_rays_batch")))
uint32_t bvh_cast_rays_batch(
    const float *origins,
    const float *dirs,
    const float *max_dists, /* nullable: if NULL, use scalar_max_dist */
    float scalar_max_dist,
    uint32_t ray_count,
    uint32_t flags,
    uint32_t layer_mask,
    float *out_dists,
    float *out_norms,
    int32_t *out_tris
) {
    uint32_t hit_count = 0;
    uint8_t lm = (uint8_t)(layer_mask & 0xffu);
    for (uint32_t i = 0; i < ray_count; i += 1) {
        uint32_t base = i * 3u;
        float rdx = dirs[base];
        float rdy = dirs[base + 1u];
        float rdz = dirs[base + 2u];
        float dlen = sqrtf_fast(rdx * rdx + rdy * rdy + rdz * rdz);
        float md = max_dists ? max_dists[i] : scalar_max_dist;
        if (!(dlen > 1e-12f) || !(md > 0.0f)) {
            out_dists[i] = -1.0f;
            out_tris[i] = -1;
            continue;
        }
        float inv_len = 1.0f / dlen;
        cast_single_nearest(
            origins[base], origins[base + 1u], origins[base + 2u],
            rdx * inv_len, rdy * inv_len, rdz * inv_len,
            md, flags, lm,
            &out_dists[i], &out_norms[base], &out_tris[i]
        );
        if (out_tris[i] >= 0) hit_count += 1u;
    }
    return hit_count;
}

__attribute__((export_name("bvh_cast_heightfield_batch")))
uint32_t bvh_cast_heightfield_batch(
    const float *points,
    uint32_t count,
    float z_ref_offset,
    float max_drop,
    uint32_t flags,
    uint32_t layer_mask,
    float z_min,
    float z_max,
    float *out_dists,
    float *out_norms,
    int32_t *out_tris
) {
    uint32_t hit_count = 0;
    uint8_t lm = (uint8_t)(layer_mask & 0xffu);
    for (uint32_t i = 0; i < count; i += 1) {
        uint32_t base = i * 3u;
        float x = points[base];
        float y = points[base + 1u];
        float z_start = points[base + 2u] + z_ref_offset;
        cast_single_nearest(
            x, y, z_start,
            0.0f, 0.0f, -1.0f,
            max_drop, flags, lm,
            &out_dists[i], &out_norms[base], &out_tris[i]
        );
        if (out_tris[i] >= 0) {
            float hz = z_start - out_dists[i];
            if (!(hz >= z_min && hz <= z_max)) {
                out_dists[i] = -1.0f;
                out_tris[i] = -1;
            } else {
                hit_count += 1u;
            }
        }
    }
    return hit_count;
}
