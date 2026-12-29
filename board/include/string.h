#ifndef DP_FREESTANDING_STRING_H_
#define DP_FREESTANDING_STRING_H_

#include <stddef.h>

void *memcpy(void *restrict dst, const void *restrict src, size_t n);
void *memmove(void *dst, const void *src, size_t n);
void *memset(void *dst, int c, size_t n);
int memcmp(const void *s1, const void *s2, size_t n);
size_t strlen(const char *s);

#endif /* DP_FREESTANDING_STRING_H_ */
