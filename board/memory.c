// Freestanding Clang and Arm EABI memory helpers. Use byte operations so
// unaligned serialized data never requires an aligned word access.
#include <string.h>
#include <stdint.h>

void *memcpy(void *restrict dst, const void *restrict src, size_t n) {
    uint8_t *d = dst;
    const uint8_t *s = src;
    for (size_t i = 0; i < n; ++i) d[i] = s[i];
    return dst;
}
void *memmove(void *dst, const void *src, size_t n) {
    uint8_t *d = dst;
    const uint8_t *s = src;
    if ((uintptr_t)d < (uintptr_t)s) {
        for (size_t i = 0; i < n; ++i) d[i] = s[i];
    } else {
        while (n) { --n; d[n] = s[n]; }
    }
    return dst;
}
void *memset(void *dst, int value, size_t n) {
    uint8_t *d = dst;
    for (size_t i = 0; i < n; ++i) d[i] = (uint8_t)value;
    return dst;
}
int memcmp(const void *p, const void *q, size_t n) {
    const uint8_t *a = p, *b = q;
    for (size_t i = 0; i < n; ++i) if (a[i] != b[i]) return a[i] - b[i];
    return 0;
}

void __aeabi_memcpy(void *dst, const void *src, size_t n) { memcpy(dst, src, n); }
void __aeabi_memmove(void *dst, const void *src, size_t n) { memmove(dst, src, n); }
void __aeabi_memclr(void *dst, size_t n) { memset(dst, 0, n); }
void __aeabi_memset(void *dst, size_t n, int value) { memset(dst, value, n); }

#define ALIGNED(name) \
    extern __typeof(name) name##4 __attribute__((alias(#name))); \
    extern __typeof(name) name##8 __attribute__((alias(#name)))
ALIGNED(__aeabi_memcpy);
ALIGNED(__aeabi_memmove);
ALIGNED(__aeabi_memclr);
ALIGNED(__aeabi_memset);
